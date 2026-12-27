# ZTrace 运行手册（v1.1 当前实现）

> 这是 `Implementation/` 层：ZTrace v1.1 runner 的操作说明，不是实验标准。
> 实验设计、重复和证据口径见 `../Standard/Experiments.md` 与 `../Standard/Evidence.md`。
> 文中的批次和命令是验证载荷，不是调试目标。v1.1 已交付；v2 P4 进行中，完整计划在本地计划（不交付）。

## 1. 前置

- 工作目录：仓库根目录（`ZerOS-System-Pro`）
- 首次准备：`Toolchain` 下 `npm install`；`Compiler/ObrCompiler/obrc(.exe)` 已存在（没有时按根 README 构建）
- 开关：`ZerOS-PRO/Hardware/Nas/Root/boot/debug` 为字节 `1`
- 预览：`http://localhost:5173/` 返回 `200`
- NAS：`http://127.0.0.1:8765/` 返回 `426`
- 工具链检查通过：`Toolchain` 下 `npm run check`
- 改了 `.obr` 或编译器库：先跑 `node ZerOS-PRO\Hardware\Nas\Server\build-guest.mjs`
- 需要 B2 源行映射时，显式跑 `node ZerOS-PRO\Hardware\Nas\Server\build-guest.mjs --debug-maps`；普通构建不会生成 `.debug`，并会删除旧的 `.debug`

`ztrace.mjs` 和普查 runner 的 preflight 都检查 5173/8765；前者还检查 `boot/debug` 字节。缺失时直接失败，不绕过。

## 2. 启动服务

Vite 和 NAS 都可能被系统回收。每次跑批次前先检查；失败时先启动，再重试。

```powershell
function Test-Http($url, $code) {
  try {
    $r = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 2 -ErrorAction Stop
    return ($r.StatusCode -eq $code)
  } catch {
    if ($_.Exception.Response -and [int]$_.Exception.Response.StatusCode -eq $code) { return $true }
    return $false
  }
}

"vite=" + (Test-Http 'http://localhost:5173/' 200)
"nas=" + (Test-Http 'http://127.0.0.1:8765/' 426)
```

启动服务（两个终端）：

```powershell
# 终端 1
cd Toolchain
npm run dev

# 终端 2，仓库根目录
node ZerOS-PRO/Hardware/Nas/Server/serve.mjs
```

日志写到 `%TEMP%\opencode\vite-*.txt` 和 `nas-*.txt`。启动后等 HTTP 检查通过，不靠固定睡眠。

## 3. 跑一次采集

### 3.1 自包含 capture CLI

`Compiler/Debugger/Tools/ztrace.mjs` 是仓库内的宿主侧采集工具，只依赖 Node 22+ 自带的 `fetch` 和 `WebSocket`，不安装外部包。它以 `ZerOSDebug.trace.status().Prompts` 的增量为命令完成信号，不以固定睡眠判断结束。

前置与第 1 节相同，另外要求：

- Node 22 或更高；`fetch`、`WebSocket` 是全局对象
- 本机有 Chrome 或 Edge；也可用 `--chrome` 指定浏览器可执行文件
- headless Chrome 没有 WebGPU 适配器时会停在 `board`；用 `--chrome` 指定 Edge，或确认 SwiftShader 开关生效
- 工具在清空 trace 后等 800ms 再打字，避免抢在 shell 读循环就绪之前
- `ZerOS-PRO/Hardware/Nas/Root/boot/debug` 是单个字节 `01`；工具只读检查，不打开、不改写
- 预览默认 `http://localhost:5173/` 返回 `200`，NAS `http://127.0.0.1:8765/` 返回 `426`
- 预览默认固定 `http://localhost:5173/`；只有临时环境才用 `--url` 指定别的端口，仓库内命令不写 5173

只抓启动报告：

```powershell
node Compiler\Debugger\Tools\ztrace.mjs --out $env:TEMP\zeros-ztrace\ztrace-boot
```

抓一条命令：

```powershell
node Compiler\Debugger\Tools\ztrace.mjs --command "seq 1 5" --out $env:TEMP\zeros-ztrace\ztrace-test --key-delay 200 --timeout 60000
```

抓多条命令：

```powershell
node Compiler\Debugger\Tools\ztrace.mjs --command "id" --command "pwd" --out $env:TEMP\zeros-ztrace\ztrace-basic
```

超时后继续下一条（后续样本可能受未完成命令影响）：

```powershell
node Compiler\Debugger\Tools\ztrace.mjs --command "sleep 10" --command "pwd" --timeout 5000 --keep-going
```

| 选项 | 默认 | 说明 |
|------|------|------|
| `--command <text>` | 无 | 要输入的命令，可重复；省略时只抓启动报告 |
| `--out <dir>` | `./ztrace-out` | 输出目录，相对当前工作目录 |
| `--timeout <ms>` | `120000` | 每条命令的硬超时；包含输入、等提示符和采集 |
| `--key-delay <ms>` | `500` | 每个字符的按键间隔 |
| `--url <url>` | `http://localhost:5173/` | 预览地址 |
| `--chrome <path>` | 自动查找 | Chrome/Edge 可执行文件 |
| `--keep-going` | 关闭 | 命令超时或出错后继续；默认中止 |

退出码：`0` 成功；`1` 采集或命令失败；`2` preflight 失败。命令失败时即使加了 `--keep-going`，最终仍返回 `1`。preflight 失败时保留 `capture.log`，不写 `capture.json`，也不改 `boot/debug`。

连接后先等 `__zerosBoot` 出现 `term-up`、`ZerOSDebug` 可用，再等壳的第一条提示符（`status().Prompts > 0`）。这条前置等待避免把启动期提示符误当成第一条命令的完成信号。

每条命令执行前调用 `trace.clear()`，记录基线 `Prompts`，按 `--key-delay` 发送按键并回车，然后轮询 `status()`，直到 `Prompts` 大于基线。超时把 `error` 写进命令对象；默认中止，`--keep-going` 时继续。

输入只支持可打印 ASCII。遇到未映射字符会直接报错，不做隐藏的文本插入。

### 3.2 本地普查 runner（可选，不交付）

`survey-a0.mjs` 是本地工具，不在仓库里；干净克隆没有它，也不需要它。需要本机普查时，自行在 `<local-dev-root>/Debug/tools/` 放一份（本地工作区由 `ZEROS_DEV_ROOT` 指定），输出写到本地临时目录。

`ztrace-corpus.mjs` 才是仓库内的全量语料入口，见下一节。

### 3.3 全命令语料

仓库内语料是 `Compiler/Debugger/Tools/ztrace-corpus.json`，覆盖 `Resource/Bin` 下除 `arg.obr` 外的全部命令。条数跟着命令源走，不再写死。runner 会先校验语料与目录一致，少一条或多一条都直接失败。开跑前在客根种下 `/temp/test` 和语料要用的文件；客根不进版本库。

**客根目录政策**：根目录只放系统目录（`app bin boot drivers font home kernel lib os share var` + `temp`），禁止散乱文件；**`/home` 留给未来用户家目录（`/home/<用户>`），测试一律不许写**；**`/temp/test` 是全部测试夹具与测试输出的集中地**（可整体清空，不伤真实数据）；`/var` 放系统状态（`/var/spool/{lp,nqs,uucp}` 等），logger 系统日志默认落 `/var/log/syslog`。该政策由 `Toolchain/repo-checks.mjs` 的目录政策检查守门：语料与 Resource 测试面出现 `/home/` 引用即失败。

```powershell
node Compiler\Debugger\Tools\ztrace-corpus.mjs --url "http://localhost:5173/" --out $env:TEMP\zeros-ztrace\ztrace-corpus --key-delay 200 --timeout 60000
```

默认整个进程有硬超时（`--timeout × 本次条数 + 120000` 毫秒），单条命令仍各有 `--timeout`。结果写到 `corpus-summary.json` 和 `corpus-summary.txt`；只有本次语料全部回到提示符、无 `error` 才返回 0。`--only name,...` 只用于定位，结果会标 `complete=false`，不能当验收。

v1.1 或 v2 要验证退出码时加 `--require-exit-codes`；v1.0 历史完成基线不加。退出码优先走宿主侧 `ProcessExit`：CPU 在服务 28 调用点直接读 `home+128`。全量曾停在 46/54（v1.1 当时），最后 8 条没有 `17 spawn`/`28 exit`，根因是 VFS 固定路径缓存耗尽；VFS 已扩到 512 项并加满时回收，v1.1 最终 **54/54**，当前语料 **171 条**，门禁 **8/8** 的最近结果以实际 capture 为准，该开关可作为发布门禁。

语料对会永久运行或读标准输入的命令使用有界调用：`xargs echo < /temp/test/test.txt` 用输入重定向制造 EOF，`yes --help` 走非法选项退出。它们验证的是命令入口和退出路径，不验证无限输出本身。

### 3.6 程序性能（ztrace-perf）

性能入口是 `Compiler\Debugger\Tools\ztrace-perf.mjs`，测量一个 Guest 可执行程序，不是 shell 内建或复合命令：

```powershell
# 稳定 3 样本 + 源行映射
node Compiler\Debugger\Tools\ztrace-perf.mjs --program /bin/id --repeat 3 --warmup 1 --profile deep --out ztrace-out\ztrace-perf-id

# 带参数的程序；参数分别给，避免 shell 引号歧义
node Compiler\Debugger\Tools\ztrace-perf.mjs --program /bin/ls --arg /temp/test --repeat 3

# 只看 JSON
node Compiler\Debugger\Tools\ztrace-perf.mjs --program /bin/id --repeat 3 --json

# 输入/显示探针
node Compiler\Debugger\Tools\ztrace-perf.mjs --program /bin/id --repeat 5 --profile quick --probe

# 事件场景（页面键盘路径，不是物理键盘）
node Compiler\Debugger\Tools\ztrace-perf.mjs --program /bin/ed --probe --scenario Compiler\Debugger\Tools\ztrace-perf-scenario-ed.json --timeout 30000

# counter 模式：只留计数，不写事件
node Compiler\Debugger\Tools\ztrace-perf.mjs --program /bin/id --repeat 1 --probe-mode counter

# 真实关闭探针页：用于 on/off 对照
node Compiler\Debugger\Tools\ztrace-perf.mjs --program /bin/id --repeat 5 --probe-mode off --out ztrace-out\ztrace-perf-probe-off-control
```

前置与 `ztrace` 相同；工具会检查 5173/8765、`boot/debug=01` 和 Node 22+。每个 warmup/baseline/target 样本独立启动一次浏览器，避免同一壳会话的状态污染；`--retry` 默认 1，失败样本在新会话重试。命令窗口来自 `Command → CommandEnd`，不使用包含按键和采集的 `elapsedMs`。

输出：

- `perf.txt`：时间去向（shell/spawn/install/program/teardown）、program 内的 services/wait/display/residual、执行/镜像、热点服务/函数、候选结论、质量和限制；
- `perf.json`：`zeros.ztrace.perf/1`，含每个有效样本、原始 capture 路径、镜像头、映射校验、聚合统计和 findings；
- `captures/`：每个样本的原始 `capture.json`、`report.txt`、`capture.log`；
- `perf.log`：预检、载荷、每个样本、重试和无效原因。

`--profile deep` 会用 `Toolchain/Build/Plan.mjs` 的同一组 sources/flags 在临时目录跑 `obrc -debug -zap`，只有临时二进制与 `Root` 目标 SHA-256 一致时才使用 `.debug`；映射失败或不一致会降级为“未映射”，不会猜函数名。`--map` 显式文件不做哈希校验，报告会标 `verified:false`。

读报告时先看 `samples`、`invalid`、`quality` 和 `限制`：目标核与壳共享时 `Exec` 包含同核壳/服务；`memory` 是宿主批次总耗时，可能与服务 span 重叠；`residual` 是残差，不是精确 CPU 时间；trace 始终开启，绝对时间包含观测开销，本版未做开/关对照；自动结论最高 E2。

trace 环只有 65,536 条；高输出/高采样程序（例如某些 `ls` 调用）可能出现 `dropped>0`。这类样本被判 invalid，工具会在新会话重试；仍失败时应缩小载荷（单文件、重定向输出或更短路径），不要把 dropped 样本当完整结论。

生产适用范围：低/中 trace 量、能在 `--timeout` 内回到提示符、退出码可观测（或明确 unknown）的 `/bin`/`/app` 程序。高输出/高采样/持续交互载荷、需要精确函数自耗时或 per-pid 内存的场景不在本版承诺内；报告会标 `shared-core`、`sample-low`、`trace 始终开启` 等限制。

`--probe` 需要 Debug 开；探针是**独立 131072 条**页，不挤占 ZTrace 65k 环。它给 `page-key → host-key → ring-key → guest → console-dirty → gpu-present → frame-present → host-frame → raf` 分段；`console-dirty` 是写入显示前标记，`gpu-present` 是 GPU/座位交出帧，`frame-present` 是页面收到整帧的 host-visible 边界。`keysWithFrame` 只表示有后续帧的按键比例，命令输入只有触发输出的最后按键会有帧，不是完整率指标。`host-frame`/`raf` 是 host-visible，不是物理显示器。`--scenario` 交给 `ztrace --scenario`，用 CDP `Input.dispatchKeyEvent` 注入软件键盘事件，不是物理键盘；目标程序必须能被该场景退出。`--probe-mode counter` 只写计数；`--probe-mode off` 用 `?perf=off` 真正不建探针页，用于 on/off 对照。探针 on/off 目前只能做“是否超过噪声”的判断，不能给精确 overhead 数字。

### 3.5 单条端到端（reap 收口的固定跑法）

M2-(d) reap 收口与以后的析构/清扫回归都用单条语料跑，vite 与 NAS 双服务先按 §1 预检就位：

```powershell
# 见证文件先清掉，避免读到上一轮残留
Remove-Item 'ZerOS-PRO\Hardware\Nas\Root\temp\test\reap.txt' -ErrorAction SilentlyContinue
node Compiler\Debugger\Tools\ztrace-corpus.mjs --only dtorreap --require-exit-codes --timeout 30000 --out $env:TEMP\zeros-ztrace\ztrace-reap
# 见证应为两个八位组 21,2（LIFO 累积 21、析构调用次数 2）
node -e "const b=require('fs').readFileSync('ZerOS-PRO/Hardware/Nas/Root/temp/test/reap.txt');console.log(b.length, Array.from(b).join(','))"
```

`--only <名字>` 只跑语料表里的一条（名字取自 `ztrace-corpus.json` 的 `name` 字段），`--require-exit-codes`
要求每条命令的退出码与语料声明一致。`dtorreap` 派生 `/bin/dtorvictim`、kill(9) 弃弃、等清扫交回后核对
`/temp/test/reap.txt`：两八位组 `21,2` 且退出 0 才算收口；退出码即析构次数（0 读成 5），直接暴露现场。
内核 `.obr` 有改动时先 `node ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs` 重建客根再跑。

### 3.4 结构对比与门禁

```powershell
node Compiler\Debugger\Tools\ztrace-diff.mjs --base $env:TEMP\zeros-ztrace\ztrace-baseline\capture.json --head $env:TEMP\zeros-ztrace\ztrace-acceptance\capture.json --check
node Compiler\Debugger\Tools\ztrace-gate.mjs --file $env:TEMP\zeros-ztrace\ztrace-acceptance\capture.json --require-features
node Compiler\Debugger\Tools\ztrace-gate.mjs --file $env:TEMP\zeros-ztrace\ztrace-corpus\capture.json --require-corpus --require-features
node Compiler\Debugger\Tools\ztrace-gate.mjs --file $env:TEMP\zeros-ztrace\ztrace-corpus\capture.json --require-corpus --require-exit-codes --require-features
```

第二条是 v2 的 G1b 门禁；v1 完成基线只用第一条。

`ztrace-diff` 只比较结构：schema、命令集合/顺序、每条命令的 `error` 类别、事件码集合、报告段落集合和停机快照签名；不比较耗时和记录条数。`--check` 有结构差异返回 1。

`ztrace-gate` 先调用 `ztrace-check`，再按开关要求检查 `memory batches` 的 `by service`/`core` 行、`gpu stages`/`phases`、`latest stops` 和至少一条 `Snapshot`，以及 171 条语料覆盖。结果写到 capture 同目录的 `gate.json`。

## 4. 读一次结果

### 4.1 ztrace 采集

- `capture.log`：带时间戳的进度，包含 preflight、浏览器、启动、每条命令和清理。
- `capture.json`：当前工具写 `schema` `zeros.ztrace.capture/2`，含 `url`、`startedAt`、`debug`、`git`、`environment`、`sourceMaps`、`boot`、`commands`、`log`。v1 的 `/1` 文件仍可读。`boot` 和每条命令都含 `status`、`report`、`entries`、`faults`、`stops`；`boot.entries` 是启动期原始记录，`faults` 是 `ZerOSDebug.faults()` 的结构化快照，`stops` 是 `ZerOSDebug.stop(0..7)` 的最近停机记录和 `Snapshot`。
- v2 命令对象另有 `windows`（trace/command/prompt 时间点与 `commandMs`）、`exitCode`、`exitCodeSource`、`exitEvents`、`outputCaptured`。`exitCode` 取命令窗口内最后一条 `TaskExit`；没有 `TaskExit` 时为 `null`，不猜。服务 28 的 `procExit` 已补诊断字，`false`/`true` 也能看到退出码。
- `report.txt`：启动报告和每条命令报告的文本拼接。
- `capture.json` 可用仓库内校验器检查结构：

```powershell
node Compiler\Debugger\Tools\ztrace-check.mjs --file $env:TEMP\zeros-ztrace\ztrace-check\capture.json
```

校验器接受 `zeros.ztrace.capture/1` 和 `/2`；只检查 schema/字段类型/每条命令的 status/report/entries/faults/stops，以及 v2 的 windows/exitCode/exitEvents/outputCaptured，不解释 trace 语义。

`faults` 是 `ZerOSDebug.faults()` 保留的故障历史，不保证只属于当前命令；启动自检留下的故障也会出现在 `boot.faults`。看 `Core/Index/Op/Stack/Window`，不要只看数量。

命令报告里的 `task waits`、`task sleeps`、`input spans` 分别对应进程等待、调度睡眠、页面按键到客侧 key ring。`input spans` 使用 ZKP1 第 7 字唯一关联号，`Input.A0` 与 `KeyConsumed.A0` 应逐条相等；`pointer spans` 只在 BIOS 设置页消费指针时出现。

`Keys.obr` 在写 key ring 次数前写 6592。没有这次写，槽数据和次数可能乱序可见，终端收不到按键；排查“输入没反应”时先确认构建包含这次写，并且没有写到 7296 或 7360。固件扫描键盘口按 `ZKP1` 匹配；设备也用 `ZKP1`。键盘线格式以 `Documents/Protocol/PhysicalHardware/Keyboard/ZKP1.md` 为准。

每条成功命令的对象含 `command`、`elapsedMs`、`windows`、`exitCode`、`exitEvents`、`outputCaptured`、`status`、`report`、`entries`、`faults`、`stops`。`entries` 是 `trace.dump()` 的原始记录数组；`status` 是采集结束时的 `Records/Pending/Dropped/Prompts`。失败命令另有 `error`，此时 `report` 为空、`entries` 为空、`stops` 为空、`windows` 为 `null`，`status` 是最后一次成功读到的值或 `null`。

`capture.log` 不写 `report` 正文，也不写 `entries` 明细；大对象只进 `capture.json`。

### 4.2 本地普查批次

先看 `run-batch-N.log` 的每条命令：

```text
records=  dropped=  pending=  prompts=
total=... top=...
```

再看 `batch-N.md` 的树：

1. `command` 总时长。
2. `svc` 的 `queue` 和执行时长。
3. 子 span：`install`、`port`、`gpu.present`。
4. `memory batches` 的每核/每服务行，以及 `gpu stages`/`phases`。
5. `core stops`、`latest stops` 和 `dropped`。

`pending` 为 1 通常表示提示符 svc 的回复尚未写回；不要仅凭 `pending` 判定命令未完成。

`source maps` 是异步加载的，而且表是**可选调试工件**：

- `source maps: core 2, core 6`：两份对照表已可用。
- `source maps: not started/loading`：普通构建没有生成 `.debug`，或页面还没读完。需要源行时用 `--debug-maps` 重编，再重载。
- `.debug` 必须和当前客映像同一次构建；旧表比没有表更危险，会给出错误源行。
- `obrc -c -debug` 写的是对象旁 `*.zlo.debug`，只用于检查单个对象；页面不读它。最终映射由 `obrld -debug` / `build-guest.mjs --debug-maps` 写成 `kernel/start.debug`、`os/sh.debug`，页面只读这两份最终表。
- 对象缓存命中不会改变最终 `.debug` 的生成时机：增量构建仍会在链接阶段按同一组对象重新生成最终表；调试映射与缓存对象必须来自同一次源/头文件哈希。
- core 7 的外部命令没有 `.debug` 表，会显示 `#地址`，这是预期。

## 5. 开关关闭测试

只在确认不影响当前会话时做：

1. 把 `boot/debug` 写成字节 `0`。
2. 重新加载页面。
3. 确认调试入口被摘掉，执行一条简单命令。
4. 恢复字节 `1`，重新加载。

关闭状态下不应出现新的 trace 页、记录或时钟读取。若仍能看到 `ZerOSDebug.trace`，说明开关落点没有生效，先修开关，不继续测性能。

## 6. 失败处理

| 现象 | 处理 |
|------|------|
| preflight 失败 | 启动 5173/8765，重新检查；不改 runner 绕过 |
| `ztrace` 报 debug 开关不是单个 `0x01` 字节 | 按提示把 `boot/debug` 写成字节 `01`，重载预览；不要改成让工具自动打开 |
| `ztrace` 等 `term-up` 或 `ZerOSDebug` 超时 | 看 `capture.log`；确认开关是字节 `01`、预览已重载、页面没有断 |
| `ztrace` 报没有按键映射 | 命令含非可打印 ASCII；换命令，不要改成隐藏插入 |
| `ztrace` 找不到浏览器 | 安装 Chrome/Edge，或用 `--chrome` 指定可执行文件 |
| 提示符超时 | 看 `run-batch-N.log` 最后一条；看 `records`/`pending`；不要先加大超时 |
| `dropped > 0` | 样本不完整；减少命令数或缩短单条命令，再跑 |
| `check` 失败 | 先修类型/lint，不跑批次 |
| 树里出现 `other spans` | 正常。没有父的 span 不强行归档；先确认它是否在命令窗口内 |
| `queue` 很高 | 先查监督核调度，不要先改服务实现 |
| 子 span 合计远小于父 | 父里仍有未记账执行段；写「未定位」，不要编原因 |
| `ztrace-corpus` 报语料与 `/bin` 不一致 | 先更新 `ztrace-corpus.json`，不要改 runner 跳过覆盖检查 |
| `ztrace-diff --check` 报结构差异 | 先确认是新增/删除事件或报告段落；只有确认是预期变更才更新基线，`--check` 不能当普通 diff 一直红着 |
| `ztrace-gate` 缺 `by service`/`phases`/`Snapshot` | 先确认采集确实有内存、GPU 和停机样本；没有样本不能伪造段落 |

## 7. 回归

修复后：

1. 同一批次、同一命令、同一节流重跑。
2. 记录修复前后范围，不只记录最好的一次；`time=` 至少 3 次才用于排序。
3. 单次 `time=` 只作线索；批次间差异大于差值时，判定为「无可辨识收益」。
4. `npm run check`、`npm test` 通过。
5. 改了观测点：至少跑一次 `ztrace-gate --require-features`；改了命令语料：跑 `ztrace-corpus` 和 `ztrace-gate --require-corpus`。
6. 改了 `.obr` 要重编客映像。
7. 原始输出留在 `--out` 目录，不写入 `Documents/Debug`。

## 8. 禁止

- 无人值守长时间跑批次。必须有日志、硬超时和明确的结束条件。
- 用单次最快值证明优化。
- 为了让报告好看而改 runner 的完成信号或超时。
- 在开关关闭时继续读旧 trace 页并当作当前样本。

## 9. Plan 3 整根验收顺序（2026-11-14）

手工把单个 `.obr` 编译进 `Hardware/Nas/Root/bin` 只适合语法检查，不能作为运行时证据：NAS/内核会按整根布局装入，零散替换容易出现旧二进制或半写入。运行时验收统一走：

1. **编译器**：跑 `Compiler/ObrCompiler/build.ps1`（Linux/WSL 用 `Compiler/ObrCompiler/build.sh`）；仓库内跑 `Compiler/ObrCompiler/tools/golden-check.mjs` 和 `method-meter.mjs`。`node Toolchain/gate.mjs` 的第 1 件直接运行同一构建脚本的 ctest，不再依赖本地例子回归探针。第 5 件直接运行 `Compiler/ObrLanguageTools/test/language.test.js` 与 `compiler.test.js`。
2. **整根客映像**：`node ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs`。失败时按报错文件复现；不要在失败的根上继续手工补二进制。成功后确认 `Root/kernel/start`、`Root/bin/*` 时间戳一致。
3. **服务重启**：重开 NAS（`node ZerOS-PRO/Hardware/Nas/Server/serve.mjs`）与 Vite 5173；确认 `boot/debug` 字节 01。
4. **ztrace 冒烟**：`ztrace --command "pwd"` 回提示符、`errors=0`；再跑全量语料（171 条）。
   当前已知会话残留：`apply` 之后同一壳会话里的下一条管道命令（如 `echo 1+1 | bc`）会挂起；`drv list` 也会超时并卡住后续命令。全量回归按每批独立启动，或先清后台作业/修 apply 与驱动查询，再判零回归。
   按键注入间隔必须 **≥1000ms**（工具在提示符后另静置 2.5s）：键盘环只有 5 个槽，固件可访问的低区没有连续空位扩环。实测 500ms 时 14 字符的路径只到 12，`cat` 会 open 失败并退 1；1000ms 下短命令正常，但 40 字符以上的 `diff -u` 仍偶发丢尾，长命令请用 **2000ms**。表现像文件命令失败，实际是输入丢了。验收脚本短命令 1000ms、长命令 2000ms。
5. **N-1**：用 ztrace 输入 `| ; : [ ] { } \ ` ~` 等字符写入 `/temp/test/special.txt`，在宿主检查文件八位组；`\n/\t/\b` 走 enter/tab/backspace 映射。
6. **N-2/N-3**：ANSI 序列回放（颜色/光标/擦除/滚动区）与 gridRead/gridWrite 对拍；`vi` 全屏和 `top --once` 已作为 73–77 的运行时样例；真机截图或格子回读仍按本条取证。
7. **N-4/调度**：service 47 `spawnMany` 150 任务、service 48 `flatDone` 计数、每核创建数（+640 起）全通；多核只影响完成时间。
