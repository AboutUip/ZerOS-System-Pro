# 从干净源码验收终端与客机

## 按改动选测

日常修改从对应的单测开始。下列命令在仓库根执行，任选一条即可。列清单和预览不会编译、打开浏览器或写入客根。

```powershell
# 文件追加与滚屏时的命令完成判断，默认只跑离线单测
npm.cmd run terminal:append --prefix Toolchain
# 只验证测试入口的选择逻辑
node Toolchain/test-runner.mjs --only terminal-selection
# 查看终端套件名，预览两项选择
node Toolchain/terminal-verify.mjs --list
node Toolchain/terminal-verify.mjs --dry-run --only terminal-login --only query-browser
```

需要真实浏览器时，设置 `ZEROS_GUEST_ROOT` 和 `ZEROS_FIRMWARE_DIR` 为同一批构建的独立客根和固件目录的绝对路径。文件追加专项只调用自己的场景：以输出填满可见行，再核对 `>`、`>>`、退出状态、精确内容与管道读回。其他套件按正式名称选择：

```powershell
npm.cmd run terminal:append --prefix Toolchain -- --browser
node Toolchain/terminal-verify.mjs --installed --only terminal-login
node Toolchain/terminal-verify.mjs --installed --only=ime-browser
# 使用现有 Dist 和隔离客根；也可只测其中一个命令
node Toolchain/terminal-verify.mjs --installed --only terminal-commands
node Toolchain/terminal-commands.test.mjs --installed --case=clear
node Toolchain/terminal-commands.test.mjs --installed --case=top
node Toolchain/terminal-commands.test.mjs --installed --case=cd
```

`terminal-commands` 在独立窗口验证清屏、重定向和下一条命令的位置，以及 `top --once`、交互进程表、自动刷新、帮助和 `q` 退出后原屏恢复。它使用实际的 `Asia/Shanghai` 时区文件和宽窗口，避免缺少时区数据时的回退路径掩盖故障。

`--only` 可重复，重复名称只跑一次。即使附带 `--bundle`，仍只运行选中的套件；选中生产包测试时须已有配套 `Toolchain/Dist`。选测结果写到命令打印的新目录下的 `Debug/terminal/selection.json` 和 `selection-progress.json`，不覆盖完整验收报告。省略 `--only` 会运行完整组合，包含压力测试。

其他测试也可缩小范围：`node Toolchain/test-runner.mjs --list` 查看 ID；`node Toolchain/test-runner.mjs --only term-grid` 只执行网格测试；调试某条命令时使用 `node Compiler/Debugger/Tools/ztrace-corpus.mjs --only printf --require-exit-codes --out <新目录>`。单命令采集需要配套的隔离客根和 ROM，报告中 `complete=false` 表示只选择了部分语料。

## 完整验收的环境和构建

安装同批[宿主编译工具](../../Compiler/ObrCompiler/README.md)、Node.js、npm、Git、Vim 9.2 和 Chrome。使用支持 `node:module.registerHooks` 及直接运行可擦除 TypeScript 的 Node.js 版本。网络回归另需 Rust 工具链及已缓存的锁定依赖。下例在 Windows PowerShell 的仓库根执行。每一轮使用新的工作目录。请勿将运行中的 NAS 卷用作测试目标。

```powershell
$run = Join-Path ([IO.Path]::GetTempPath()) ('zeros-check-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $run | Out-Null
$env:ZEROS_DEV_ROOT = Join-Path $run 'results'
$env:ZEROS_GUEST_ROOT = Join-Path $run 'Root'
$env:ZEROS_ZBIN_CACHE_DIR = Join-Path $run 'cache'
$env:ZEROS_FIRMWARE_DIR = Join-Path $run 'firmware'
npm.cmd ci --prefix Toolchain
npm.cmd run gate --prefix Toolchain
node ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs --full --verify --jobs 4
npm.cmd run guest:verify --prefix Toolchain
npm.cmd run interactive:check --prefix Toolchain
npm.cmd run driver:test --prefix Toolchain
npm.cmd run build --prefix Toolchain
```

任何一步退出非零时先查看该步骤的日志。`gate` 自建隔离卷，按 1、3、2、4、5 的次序执行编译器、客机、回归、启动和编辑器检查。之后的 `build-guest` 将供交互验收的整套制品发布到 `$env:ZEROS_GUEST_ROOT`，`build` 在 `Toolchain/Dist` 写生产包并在指定目录生成 ROM。`npm.cmd test --prefix Toolchain -- --list` 只展示清单。用 `--keep-going` 可保留失败并继续其余项，最终退出码仍反映失败。

## 整机交互

在同一终端逐条执行。交互测试使用临时浏览器配置、回环端口、独立卷和合成账号，各测试复用的是已校验的映像。不要并行运行性能验收。Chrome 自动发现失败时，将 `ZEROS_CHROME` 设为可执行文件的绝对路径。

```powershell
npm.cmd run terminal:verify --prefix Toolchain -- --installed --bundle
npm.cmd run terminal:clipboard --prefix Toolchain
npm.cmd run pi:ui --prefix Toolchain
npm.cmd run terminal:managed --prefix Toolchain
npm.cmd run terminal:queries --prefix Toolchain
npm.cmd run terminal:activity --prefix Toolchain -- --browser --installed
npm.cmd run terminal:resize --prefix Toolchain
npm.cmd run terminal:commands --prefix Toolchain -- m4 --prebuilt
npm.cmd run terminal:commands --prefix Toolchain -- nice --prebuilt
npm.cmd run terminal:commands --prefix Toolchain -- sccs --prebuilt
npm.cmd run terminal:uucp --prefix Toolchain
npm.cmd run crypto:guest --prefix Toolchain -- --installed
node Toolchain/loader-launch.test.mjs --installed
npm.cmd run ime:scale --prefix Toolchain
npm.cmd run ime:activation --prefix Toolchain
npm.cmd run ime:profile --prefix Toolchain -- --rows 8192 --samples 1 --idle-ms 2500 --paste-bytes 2048
npm.cmd run ztrace:browser --prefix Toolchain
npm.cmd run ztrace:destructors --prefix Toolchain
npm.cmd run terminal:profile --prefix Toolchain -- --guest-root="$env:ZEROS_GUEST_ROOT" --out="$run\input.json"
```

- `terminal:verify` 验证内核、用户程序、驱动登记及动态依赖的角色、符号和哈希。通过后写 `$env:ZEROS_DEV_ROOT/Debug/terminal/acceptance.json`。其中登录使用新生成的口令和独立的账号库；`terminal:root` 测试真实登录、UID 0、常驻输入法、[本人会话](../Who.md)、[数值审计](../Syslog.md)、中文写回及注销。普通账号应收到会话表与审计表拒权结果。`ime:browser` 覆盖物理键、词库切换、Vim 和敏感输入。
- `terminal:resize` 先填入 544 行历史并切回原控制台，再在同一个有未保存修改的 Vim 中连续缩放四轮。网格在扩容遇到内存压力时可释放最旧的不可见历史行，前台内容和当前可见回滚区必须保留。
- `--bundle` 额外检查两次生产页面启动。第一次从合成 Shell 会话验证键盘、小键盘、Vim 写入、管道退出码和合成画面；第二次使用默认登录服务及隔离合成账号，校验 UID、常驻输入法、中文读写与注销。后者仅在该临时卷开启调试以读取可见网格，不保存口令和屏幕。
- `zbin:system`（`gate` 第 4 步）逐个核验已安装映像的种类、导入和 CODE 中的监督指令。只有内核和固件可执行 `platform`；`crash` 与 `trapuser` 是两条有意触发权限拒绝的测试命令，各只允许其指定的一次尝试。此处的路径匹配只约束验收清单，运行时执行权限完全取决于处理器模式。
- `terminal:clipboard` 使用内存剪贴板，核对前台作业、取消、失焦、切台、改绑、错误注入防护、Vim 块选及跨帧 UTF-8。单独检查直接粘贴用 `node Toolchain/terminal-clipboard.test.mjs --installed --case=paste`。检查输出的 `clipboard-results.json` 中每一项的 `ok`。
- `pi:ui` 使用正式 `/app/pi` 和只含合成对话的客机测试程序，不连接模型服务。`terminal:managed` 使用受限子进程和二进制测试记录，核对 PTY 回收、访问限制和跨服务重启的读回及删除。没有私有存储授权的会话应明确拒绝相关操作。
- `terminal:queries` 检查 `df`、`ls -sk`、`ulimit -n`、`ulimit -v` 的真实输出和退出状态，验证进程采样、短缓冲、权限受限的事件查询、线程核掩码以及子进程收紧限制后父 Shell 不变。还核对 `file` 对程序、库和驱动的识别、`nm` 的真实符号与 `strip` 只删除调试旁文件的行为。`terminal:verify` 已串行运行该项、`terminal:managed` 和登录测试；排查单项时可独立运行。
- `lscpu` 和 `mount` 读取客机的公开硬件字段；`umount port2` 必须拒绝拆除活动设备。`display --query` 读取当前像素尺寸；具备能力 39 的可见前台可通过 `display -s 800x480` 请求固定尺寸，再用 `display --auto` 恢复随窗调整。每次均核对面板状态及 `/boot/display`。普通账号可查询寄存器个数，更改尺寸时应被拒绝，设备记录须保持原样。
- `ime:scale` 在源码树外临时生成大词库，测试真实 Obr 引擎的初始化、查询、重载、损坏与恢复。`ime:activation` 对照两份等长索引和分步激活结果；真实登录下的 8192 条激活专项另需一个尚不存在的绝对路径作 `ZEROS_DEV_ROOT`，运行 `npm.cmd run ime:login-session --prefix Toolchain`。导入自己的 Rime 数据请参阅 [CLI 指南](../IME/CLI.md)，不要把词库、索引或含个人数据的卷放入发行目录。
- 一期普通按键响应要求 **1000 次样本全部完成，每次 ≤ 500 ms**。`terminal:stress` 从 Chrome 输入提交测到客机网格，并检查键盘代次、溢出和异常。另有 1000 次补全、100 次 Vim 启动、1/10 MiB 文件逐字节读回和万字输入。`terminal:profile` 默认另测 1000 次，分别记录网格时间、第一张正确合成截图的时间上界和抓帧开销；两种测量的最大值均需达标。这不包含物理屏幕扫描时间。短样本和 `--grid-only` 只作诊断，`phaseOne` 为 `null`。报告保留 p50、p95、p99 和最大值，以及原 I1 长期目标（p95 ≤ 33 ms、p99 ≤ 50 ms、最大值 < 1000 ms）的对照结果。

## 发行与归档

另见 [IME 交互测量](../../Toolchain/ime-interaction-profile.md) 和 [ZTrace 采集](../Debug/Implementation/Runbook.md)。`ime:profile` 在临时客卷上记录建索引与前台输入的重叠区间、候选合成、切换、粘贴及进程资源样本。`ztrace:browser` 检查采集、退出码、工具消费与源码映射；其小语料用于工具自检。全命令验收另运行 `node Compiler/Debugger/Tools/ztrace-corpus.mjs --out "$run\corpus" --require-exit-codes`，核对 `complete` 与逐项退出状态。

`node Toolchain/release-build.mjs --output <新目录> --evidence <证据目录> --work <独立工作目录>` 需要可用的 Windows GNU C++、Rust GNU 目标、VSCE 和纯 ASCII 工作路径。完整运行会比较两次构建的目录、清单、SDK、VSIX、内核、依赖、固件、网卡和 ZIP，并演练安装、升级、回滚和数据恢复。Linux 安装盘的介质校验和虚拟机要求见[安装器文档](../../Compiler/Installer/README.md)。自动分区试验只能使用新建的空白虚拟磁盘。

验收记录应附源码和制品摘要、命令与退出状态、运行环境、未执行项目以及原始分位数。保留历史记录；若共享库、内核、驱动、宿主运行时或输入条件改变，需重新验证受影响的结果。

## 实机对照画面

2027-01-01 在隔离 Chromium 会话中，`terminal-e2e` 的 42 个场景通过。以下画面分别用于核对中文双宽单元格和会话重载后的恢复提示。该次回放只覆盖交互场景，其他门禁需按本页单独检查。

![Vim 显示中英文文本和未保存标记](./ZbinEditing.png)

![重新打开后在内存中恢复未保存的文本，等待用户确认写回](./ZbinRecovery.png)
