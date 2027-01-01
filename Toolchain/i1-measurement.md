# ZerOS 客机性能测量

从同一批 ZCP3/ZBIN/ZKABI2 制品建立当前性能基线。离线测试验证计划、统计、负例、夹具和证据完整性；`--plan-only` 与 `--dry-run` 不采样。只把真实执行且达到门槛的工作负载记入验收结果。

## 制品和环境

- `--root` 是产品源码根。设置 `ZEROS_GUEST_ROOT` 为本次专用、可丢弃的绝对客根。默认 NAS 客根不可作为探针输入。先运行 `node ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs --full --verify`；运行探针时复用产品映像验证，浏览器的 NAS 服务和宿主夹具直接读写同一个显式客根。
- 使用独立、空的 `--out` 目录。记录编译器和制品摘要、构建命令及退出码、浏览器版本、主机 CPU/内存/电源、屏幕尺寸和刷新率、夹具大小与 SHA-256。不同构建的回归使用等价环境、负载和阈值，并保留各自原始证据。
- 浏览器采样使用前台窗口、独立临时配置、固定显示，并用 `/boot/debug=0` 关闭 Host Trace。默认独占回环端口 **15181（页面）、18765（NAS）、18766（需要时的 NIC）、19421（CDP）**。冲突时设置 `ZEROS_I1_PREVIEW_PORT`、`ZEROS_I1_NAS_PORT`、`ZEROS_I1_NIC_PORT`、`ZEROS_I1_DEBUG_PORT`，整批保持一致。专用 Vite 只重定向本次加载的设备 URL；不改产品源码，也不复用原有服务。NAS 就绪要求 ZNP2 的 HTTP Upgrade 响应（426），页面要求 Vite 返回成功，终端就绪要求 tty1 的真实 Shell 提示符，`term-up` 或启动日志只作诊断。

## 入口

从仓库根运行。每条命令使用不同输出目录；浏览器路径和 NIC 路径由该次测量明确指定。

| 职责 | 入口 |
|---|---|
| 工作负载、采样计划、原始样本检查 | `node Toolchain/i1-bench-runner.mjs --manifest`；`--plan --workload=…`；`--verify --run-dir=… --require-hashes`；`--report --run-dir=… --require-hashes` |
| 浏览器冷启动 | `node Toolchain/i1-cold-start-probe.mjs --out=… --starts=10 --chrome=…` |
| tty1/tty3 切台 | 在冷启动入口加 `--switches`，最后一次冷启动计时结束后单独采集 5 轮 ×（5 次预热 + 30 次计分） |
| 短命令和复制分段 | `node Toolchain/i1-browser-sampler.mjs --out=… --workloads=… --chrome=…` |
| 目录、读写持久化、可回显网络、长任务 | `node Toolchain/i1-interactive-probe.mjs --out=… --profile=hot --nic-bin=… --chrome=…` |
| 多尺寸存储 | `node Toolchain/i1-storage-random-probe.mjs --out=… --profile=hot --chrome=…` |
| NIC 线速、客机正常/静默目的端 | `node Toolchain/i1-network-probe.mjs --out=… --profile=hot --nic-bin=… --chrome=…`；可用 `--workloads=…` 选择项目，报告的范围为实际选择 |
| 输入到正确字形：画布与 Chromium 合成面 | `node Toolchain/i1-input-latency-probe.mjs --out=… --chrome=…` |
| 同机对照、扩展性评估 | `node Toolchain/i1-host-controls-probe.mjs --out=… --chrome=…`；`node Toolchain/i1-scaling-evaluator.mjs --input=… --out=…` |
| 证据索引 | `node Toolchain/i2-evidence-index.mjs --evidence-root=…`；树中每个测量子目录保存 `SHA256SUMS` 及 `summary.json` 或 `audit.json` |

### 新建隔离客根并实测

从仓库根运行。先按[验收入口](../Documents/Terminal/Verification.md)安装依赖并构建工具。`$chrome`、`$nicBin` 分别指向本轮 Chrome 和同源的 `zeros-nic` 可执行文件。每次使用新证据目录。

```powershell
$env:OBRC = (Resolve-Path 'Compiler/ObrCompiler/obrc.exe').Path
$env:ZEROS_ZBIN_OBRC = $env:OBRC
$run = Join-Path ([IO.Path]::GetTempPath()) ('zeros-i1-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $run | Out-Null
$env:ZEROS_GUEST_ROOT = Join-Path $run 'Root'
$env:ZEROS_ZBIN_CACHE_DIR = Join-Path $run 'cache'
$env:ZEROS_FIRMWARE_DIR = Join-Path $run 'firmware'
node ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs --full --verify --root "$env:ZEROS_GUEST_ROOT"
if ($LASTEXITCODE) { throw 'Guest build failed' }
node Toolchain/i1-guest-root.mjs --configure-terminal
if ($LASTEXITCODE) { throw 'Terminal preparation failed' }
try {
  node Toolchain/i1-cold-start-probe.mjs "--out=$run/cold" --starts=10 --switches "--chrome=$chrome"
  if ($LASTEXITCODE) { throw 'Cold start check failed' }
  node Toolchain/i1-input-latency-probe.mjs "--out=$run/input" "--chrome=$chrome"
  if ($LASTEXITCODE) { throw 'Input check failed' }
  node Toolchain/a0-manifest.mjs "--out=$run/inputs" "--chrome=$chrome" "--nic-bin=$nicBin" "--firmware=$env:ZEROS_FIRMWARE_DIR"
  if ($LASTEXITCODE) { throw 'Manifest failed' }
} finally {
  node Toolchain/i1-guest-root.mjs --restore-terminal
  if ($LASTEXITCODE) { throw 'Terminal restore failed' }
}
```

准备终端仅用于显式指定的可丢弃全根：保存原 `etc/init.conf`，将 tty1/tty3 指向生产 `/bin/term` 和 `/os/sh`，保留非终端服务，不登录账号。采集完成后恢复原文件。只做离线清单时可省略 `--chrome`、`--nic-bin`、`--firmware`；清单哈希当前产品映像、指定工具、源文件和客机输入，不收集账号、Git 或历史样本。用于同批比较的清单应在恢复 `init.conf` 之前写入。

### 需要保留的输出

- **输入清单**：`inputs.json`、`summary.json`、`SHA256SUMS`；另保留本次构建日志、固件和浏览器版本、屏幕尺寸/刷新率及主机电源设置。
- **启动与切台**：冷启动目录的 `report.json`、`source-state.json`、`summary.json`、`process-logs/`、`SHA256SUMS`；开启切台时另留 `terminal-switches.json` 和两份 `switch-tty*.png.base64`。切台按生产快捷键 `Ctrl+Alt+PageDown`，以匹配目标终端的 Chromium 合成面截图回执为终点；保留方向、超时、缺失样本和上界分位数。启动终点单独记为首次读到 tty1 提示符的墙钟上界，包括观测轮询；它不是画面提交时刻。
- **短命令/存储/网络**：保留 `plan.json`（若入口生成）、`report.json`、`summary.json`、原始样本和日志、`SHA256SUMS`。每次命令通过 Shell 自身渲染的一次性提示符和退出状态判定完成，原命令及参数照常执行。可见终端流是 stdout/stderr 合流，长输出的正确性以单独的重定向文件校验；滚出网格的内容不可据此声明完整。ZKABI2 配对明细若无法从产品取得，复制分段保持无效，不从端到端时间反推。
- **输入**：`report.json` 中的画布字形时刻与 `visiblePresentation` 分列；保留 `compositor-calibration/*.png.base64`、`source-state.json`、`summary.json` 和 `SHA256SUMS`。PNG 文本解码后是合成面参考图；只有截图区域匹配校准字形才计入可见上界（keydown 到 CDP 回执，包含采集开销）。合成面不等于物理屏幕扫描输出。

## 负载和判定

- **Host Trace**：浏览器探针要求 `Records`、`Pending`、`Dropped`、`Written`、`Overwritten`、`Rejected`、`PageBytes`、`Capacity` 都是数值 `0`，且 `Audit` 是 `false`。缺字段、无快照或仍分配 Trace 页均不能证明关闭。
- **客机网格**：命令探针中 `i1-terminal-observe` 的 `Prompts` 是在 tty1 可见网格匹配到本条命令的一次性提示符的累计次数，`Status` 从该提示符解析退出码；两者都不是 Host Trace 字段。连续字形探针不提交 Enter，独立校验末次网格中的输入、脚本的按键计数与错误、画布和合成面；GPU 协议读回／复制计数必须在前后均可读，两条输入环必须各有完整的错误计数。缺失或倒退的计数不会作为零增量通过。离线负例：`node --test Toolchain/i1-input-latency-probe.test.mjs`。
- 热态每项至少 5 轮，每轮 5 次预热、30 次计分；冷启动至少 10 次，每次启动全新的浏览器进程和配置。保留每次执行状态、每轮中位数及最近秩 p50/p95/p99/max。失败、超时及缺样本保留原因和 `null`，不用 0 计算吞吐。`maxSuccess` 是实际成功值，必须附带来源负载和单位。
- 短命令使用 1 MiB、6.3 MiB、1000 项目录与受控短输出；检查退出状态、输出/事件完整性，复制还要检查实际写回的 SHA-256。常规交互逐样本 `<1000 ms`，短命令 p95 `≤500 ms`。长任务分别记录首个真实结果、进度与最终提示符，首字节不算完成。
- 1 MiB 复制按 ZKABI2 配对的 `read/pread`、`write/pwrite` 累加数据阶段，p95 `≤20 ms`；另测 `open`、显式 `flush/close` 与 `exit` 到父进程 `wait` 返回，p95 `≤100 ms`。端到端提示符延时另记。缺失产品时间戳、配对丢失或探针环覆盖都使分段无效。
- 1/16/64/512 MiB 使用每尺寸固定种子的确定性不可压缩夹具，校验长度、SHA-256 和随机性；覆写保护和清理均有检查。读、写、双向复制分别测量，复制有效吞吐只计一次载荷。宿主页缓存无法确认淘汰时，冷存储仍标为未通过；热态结果单独报告。
- 1 MiB ZNC2 线内数据阶段 p95 `≤20 ms`；64 MiB 相对同轮同主机 TCP 二进制对照的中位吞吐 `≥50%`。这两个项目测 NIC 线内路径；客机应用链路另用正常响应、静默超时 `≤800 ms` 及用户显式长等待验证。20 ms RTT、0 丢包、100 Mbit/s、16 MiB 的真实形状链路仍须证明 `≥70 Mbit/s`、窗口不少于 250000 B 且无逐段停等；`--controlled-link=detect` 只查前置条件，保留所有样本为阻塞。

### 整形链路的本地复验

```powershell
$env:OBRC = (Resolve-Path 'Compiler/ObrCompiler/obrc.exe').Path
node --test Toolchain/i1-shaped-link.test.mjs
node Toolchain/nic-shaped-link.mjs --bytes=16777216
node Toolchain/nic-shaped-link.mjs --wire-only "--nic-bin=$nicBin"
```

第一个入口同时覆盖完整工作负载、16 KiB 不足窗口和全丢包负例。第二个入口默认使用 20 ms RTT、100 Mbit/s、0 丢包和 512 KiB 窗口；两端编译当前 `Driver/Nic`，在生产 ZCP3 上执行，走实际 ZKABI2 客户端和 ZNC2 编解码。夹具只实现需要的设备、分配和时钟边界，以固定种子调度双向帧，不监听端口。吞吐分母是首数据帧进入线路至最后数据帧到达的逻辑时间，分子只计一次经接收端验证的 16 MiB；握手、浏览器及宿主执行时间单列或不计。首个累计 ACK 到达发送端前已提交的多段数据用于判定逐段停等。

`--wire-only` 默认通过当前 NIC 服务的 ZNC2 在系统分配的临时回环端口上发送 256 个 64 KiB 帧，按收到的帧验 SHA-256，进程结束时清理端口；`--nic-bin` 应指向支持整形且能报告实际监听地址的构建。该入口只衡量独立 NIC 服务墙钟时间。两个入口分别输出 `deterministic-virtual-time` 和 `standalone-znc2-wall-clock`，都不能将整机 `network-rtt20-100mbit-16mib` 的阻塞样本改为通过。
### 输入及长期对照

一期普通按键以 `terminal:stress` 和 `terminal:profile` 验收：网格和合成面各至少 1000 个完整样本，最大值均须 `≤500 ms`，并核查错误、丢失和键盘溢出。I1 独立诊断保留长期对照 p95 `≤33 ms`、p99 `≤50 ms`、最大 `<1000 ms`，画布与合成面分别计算，缺失证据不能评为达标。扩展性评估保留 1/4/7 核相同负载、16 核实测绝对速率与非阻塞任务指标。混合压力至少 60 分钟，需单独排期并核查排空后的资源；评估器不构造耐久报告。

冷启动、空闲 CPU、内存峰值、调度、2K 呈现、输入法初始化/切换与候选刷新按真实负载记录。同一设备和条件下先建立实测基线并由负责人确认预算；样本、制品或呈现链路缺失时保持未签收。
