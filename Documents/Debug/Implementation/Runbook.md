# ZTrace 运行手册（ZBIN / ZCP3）

> 这是 `Implementation/` 层：ZTrace runner 的操作说明。[V1.1](./V1.1.md) 是历史交付记录。
> 实验设计、重复和证据口径见 `../Standard/Experiments.md` 与 `../Standard/Evidence.md`。

## 1. 前置

- 从仓库根目录运行。需要 Node 22+、`Toolchain` 的 npm 依赖及本机 Chrome/Edge（可设 `ZEROS_CHROME` 或给采集器传 `--chrome`）。
- `ZEROS_GUEST_ROOT` 指向已构建的隔离安装根；`ZEROS_FIRMWARE_DIR` 指向同次构建的 `Bios`、`Logo`、`Load` 目录。两者须为绝对路径；拒绝默认 NAS 根。
- 启动前校验 ROM。只从安装根按构建计划取程序和字体；调试开关写入临时客根。Chrome 使用一次性配置，系统剪贴板由合成 API 替代。安装输入保持只读；临时工作区结束后删除。

## 2. 设置路径

```powershell
$env:ZEROS_GUEST_ROOT = (Resolve-Path .\disposable-install\Root).Path
$env:ZEROS_FIRMWARE_DIR = (Resolve-Path .\disposable-install\firmware).Path
function New-ZTraceOut { Join-Path ([IO.Path]::GetTempPath()) ('ztrace-' + [guid]::NewGuid()) }
$out = New-ZTraceOut
```

工具自行启动回环预览与 NAS，端口由系统分配。每次运行使用新的输出目录。宿主用现行 NAS 授权接口绑定新浏览器页面。

## 3. 第一次采集

### 3.1 启动和命令采集

```powershell
node Compiler/Debugger/Tools/ztrace.mjs --out $out --command /bin/true --command /bin/false
```

省略 `--command` 只采集启动。命令经浏览器正常文本输入和 Enter 投递。采集器用只读终端网格确认输入回显与提示符重新出现，先采集诊断，再独立执行带随机标记的 `echo …:$?`，只接受整行标记结果。`exitCode` 来自 Shell；内核退出事件另存为 `exitEvents`。采集成功可以包含命令退出 1。

输出未换行时，提示符会紧跟在最后一个字符后面。采集器识别当前网格末尾的提示符，提交前检查提示符后的整条回显，按实际列宽处理软换行。用 `node Compiler/Debugger/Tools/ztrace-browser-test.mjs printf` 可独立验证原命令 `printf hi` 以及下一条 `/bin/false`，预期退出码依次为 `0`、`1`。

| 选项 | 默认 | 说明 |
|---|---|---|
| `--out <dir>` | `./ztrace-out` | 产物目录，需与两个安装输入分开 |
| `--timeout <ms>` | `120000` | 每条命令的输入、完成、采集与退出码确认期限 |
| `--key-delay <ms>` | `0` | 大于零时逐键投递并使用指定间隔 |
| `--keep-going` | 关闭 | 失败后尝试用 Ctrl+C 和带标记的 Shell 命令重新同步；验证后才继续 |
| `--check-file <path>` | 无 | 只检查临时客根的 `/temp`、`/tmp`、`/var/log` 文件；写大小和 SHA-256 |

输出 `capture.json`、`report.txt`、`capture.log`。采集器退出 0 表示请求采集成功，1 表示采集失败，2 表示参数、输入检查或计时预算失败。超时记录 `failureStage` 和可取得的诊断；未确认的退出码保持为空。

### 3.2 命令语料

`Compiler/Debugger/Tools/ztrace-corpus.json` 的条目与 `Resource/Bin` 中定义 `main` 的程序一一对应；runner 启动前检查清单覆盖及所选已安装映像。临时客根预置合成输入、锁定账户、空邮件与作业队列目录。运行只用独立浏览器、预览和 NAS。提交的命令、预期退出码及原始诊断均可在对应运行的产物中核对。

```powershell
$out = New-ZTraceOut
node Compiler/Debugger/Tools/ztrace-corpus.mjs --out $out --require-exit-codes --only compress,fuser,kill,logname,mailx
```

全量验收省略 `--only`。默认每条命令 45 秒，整个采集的预算为 `--timeout × 所选条数 + 120000ms`。超时仍记失败；采集器验证 Shell 重新可用后才继续，剩余漏项会列入汇总。watchdog 的取消和临时工作区清理是宿主生命周期处理，不是对客体析构或资源回收的断言。

汇总字段：`selected` 是本次选择数，`captured` 是至少取得一条对应记录的命令数（含超时诊断），`completed` 是有唯一记录并已核验终端完成及退出状态的命令数。`missing` 列出未采集条目；`duplicates`、`unexpected` 记录归属异常。`complete` 要求整份清单逐条完成且无漏项、重复、额外记录或 watchdog 中止。严格退出码要求由 `--require-exit-codes` 加入；失败数独立于覆盖数。子集即使通过也会退出 1 并标记 `complete=false`，请同时核对 `failed` 和 `processExit`。

逐项 `outcome` 区分 `missing`（无对应记录）、`missing-exit`（有记录但缺退出码）、`unverified`（身份或完成证据不足）、`timeout`、`capture-error`、`duplicate`、`zero` 和 `nonzero`。非零可以是预期负例。重复记录不会任选一条作为通过凭据。

### 3.3 复现前置条件

| 场景 | 合成前置条件与断言 |
|---|---|
| 普通文件、压缩及归档 | `/temp/test` 包含文本、源文件、归档、压缩和补丁输入。`compress` 消费独立副本；`lex`、`tic`、`delta`、`mailx` 等后续条目仍能打开原来的明文输入。 |
| 有状态的文件命令 | 保持运行顺序：`apply → ex`、`cp → mv → rm`、`mkdir → rmdir`。用 `--only` 重现后项时，把真实产生输入的前项一起选上。 |
| SCCS | `admin` 真实创建 s 文件，供 `delta/get/prs/rmdel/sact/sccs/unget` 使用；`rmdel -r 1.2` 要求先由 `delta` 创建修订。`unget` 是没有待撤销签出的负例。夹具不会预写修订或签出记录。 |
| 进程及身份 | 对被 Shell 同名内建遮蔽的语料使用 `/bin/...`。`fuser` 由实际 stdin 重定向持有文件；无参 `/bin/kill` 仍是负例。`logname` 的负例让 `/bin/env` 删除两个身份变量，正例单独给同一程序合成工作身份。 |
| 邮件、排队与设备 | `/var/mail` 和各队列目录为空起步；写入由实际程序执行。网络项用帮助、版本或非法地址，用户项使用合成账户或不存在的名字。`write` 成功仍要求能打开真实客体控制台设备，不用普通文件替代。 |
| 有界退出及负例 | 保留原来的输入工作量和预期码。`yes --help` 是成功用法；语料通过不支持的选项覆盖其有界失败分支。`xargs` 保留文件重定向及 EOF。不存在或不支持的目标须由真实程序返回结果。 |

运行 `node Compiler/Debugger/Tools/ztrace-browser-test.mjs fixtures` 可核验持有者正反例、身份正反例及真实邮箱从无到有。覆盖回归可独立运行 `node --test Compiler/Debugger/Tools/ztrace-corpus-test.mjs`。

### 3.4 程序性能（ztrace-perf）

性能入口是 `Compiler\Debugger\Tools\ztrace-perf.mjs`，测量一个 Guest 可执行程序，不是 shell 内建或复合命令：

```powershell
# 稳定 3 样本 + 源行映射
node Compiler\Debugger\Tools\ztrace-perf.mjs --program /bin/id --repeat 3 --warmup 1 --profile deep --out (New-ZTraceOut)

# 带参数的程序；参数分别给，避免 shell 引号歧义
node Compiler\Debugger\Tools\ztrace-perf.mjs --program /bin/ls --arg /temp/test --repeat 3 --out (New-ZTraceOut)

# 只看 JSON
node Compiler\Debugger\Tools\ztrace-perf.mjs --program /bin/id --repeat 3 --json --out (New-ZTraceOut)

# 输入/显示探针
node Compiler\Debugger\Tools\ztrace-perf.mjs --program /bin/id --repeat 5 --profile quick --probe --out (New-ZTraceOut)

# 事件场景（页面键盘路径，不是物理键盘）
node Compiler\Debugger\Tools\ztrace-perf.mjs --program /bin/ed --probe --scenario Compiler\Debugger\Tools\ztrace-perf-scenario-ed.json --timeout 30000 --out (New-ZTraceOut)

# counter 模式：只留计数，不写事件
node Compiler\Debugger\Tools\ztrace-perf.mjs --program /bin/id --repeat 1 --probe-mode counter --out (New-ZTraceOut)

# 真实关闭探针页：用于 on/off 对照
node Compiler\Debugger\Tools\ztrace-perf.mjs --program /bin/id --repeat 5 --probe-mode off --out (New-ZTraceOut)
```

前置与 `ztrace` 相同。每个 warmup/baseline/target 样本独立启动浏览器。若无配对的 `Command → CommandEnd`，`windows.source=submit-to-visible-prompt` 表示从回车提交到网格观测到提示符的外部时间上界（包含显示和轮询），`windows.commandMs` 保持为空。perf 用该区间筛选实际 install/exit 事件并标注窗口来源。该上界不能当成 Shell 执行耗时。探针在退出码标记提交前采集。

现代抓取可能只有终端完成、Shell 退出码和探针计数，没有可归属到目标映像的 install span。此时仍报告实际观测值；目标程序窗口为 `unconfirmed`，程序耗时为空，不进入程序耗时统计。

输出：

- `perf.txt`：时间去向（shell/spawn/install/program/teardown）、program 内的 services/wait/display/residual、执行/镜像、热点服务/函数、候选结论、质量和限制；
- `perf.json`：`zeros.ztrace.perf/1`，含每个有效样本、原始 capture 路径、镜像头、映射校验、聚合统计和 findings；
- `captures/`：每个样本的原始 `capture.json`、`report.txt`、`capture.log`；
- `perf.log`：预检、载荷、每个样本、重试和无效原因。

`--profile deep` 增加基线样本。两种 profile 均从实际 ZBIN 的 CODE 统计静态指令和助记符，默认寻找映像旁的 `.debug`，也可用 `--map` 指定。存在的侧车必须符合映像格式版本、类型、CODE 长度和 CODE 哈希；失配或无法解析就拒绝。没有默认侧车时仍可采集耗时。

运行时采样的 `Insn.A0` 是 ZCP3 字节 PC。只有捕获了目标装载且提供 `--code-base <地址>` 时，才能用实际 CODE 映射起点匹配指令边界，两者相减得到 CODE 偏移。缺少事件或基址时，报告只提供已有数据，PC 不归属到目标源码；窗口未确认时不把命令壳的执行计数归给目标。实时热点还依赖运行时产生相应事件。

### 3.5 离线查映像、源码和错误栈

```powershell
# 用编译器原始输出；-shared -debug 可检查共享库
Compiler/ObrCompiler/obrc.exe sample.obr -debug -o sample.zbin
node Compiler/Debugger/Tools/ztrace-zbin-map.mjs view sample.zbin --debug sample.zbin.debug
node Compiler/Debugger/Tools/ztrace-zbin-map.mjs line --image sample.zbin --debug sample.zbin.debug --line 2
node Compiler/Debugger/Tools/ztrace-zbin-map.mjs errors --image sample.zbin --debug sample.zbin.debug
```

`map --pc` 默认接收侧车 `basePc` 坐标；处理运行时 PC 时同时给出 `--image` 和 `--code-base`。例如，CODE 映射起点为 `0x1000`、两个栈帧 PC 分别为 `0x1010` 和 `0x1050` 时：

```powershell
node Compiler/Debugger/Tools/ztrace-zbin-map.mjs stack --image sample.zbin --debug sample.zbin.debug --code-base 0x1000 --pc 0x1010 --pc 0x1050 --json
```

用实际加载地址替换示例数字；CODE 起点可能不同于程序入口。`stack` 输出原始 `runtimePc` 和匹配的 `site`，超出本映像或非指令边界的帧标为 `site: null`。处理共享库中的帧时，用对应库及其 CODE 装载地址。

读报告时先看 `samples`、`invalid`、`quality` 和 `限制`：目标核与壳共享时 `Exec` 包含同核壳/服务；`memory` 是宿主批次总耗时，可能与服务 span 重叠；`residual` 是残差，不是精确 CPU 时间；trace 始终开启，绝对时间包含观测开销，本版未做开/关对照；自动结论最高 E2。

报告从当前 `status.Capacity`、`Overwritten`、`Rejected` 和 `Dropped` 读取 trace 页容量及丢失情况。不要用不完整的记录作完整归因，也不要用更小的输入替换需要验证的原负载。

生产适用范围：低/中 trace 量、能在 `--timeout` 内回到提示符、退出码可观测（或明确 unknown）的 `/bin`/`/app` 程序。高输出/高采样/持续交互载荷、需要精确函数自耗时或 per-pid 内存的场景不在本版承诺内；报告会标 `shared-core`、`sample-low`、`trace 始终开启` 等限制。

`--probe` 读取独立 PerfProbe。现行可观察的边界和字段见 [Observability](./Observability.md#输入与显示的可见边界)。不要把旧 `guestMs` 或 `input spans` 当作现行 ZKP2 逐键消费/回显证据；`guest-input` 只记输入环游标推进。`--scenario` 注入 CDP 软件键盘事件，`--probe-mode counter` 只写计数，`off` 不建探针页。帧标记不是物理呈现。

### 3.6 析构与退出回收语料

需要单独重现时，使用新输出目录运行 `ztrace-corpus.mjs --only dtorreap,dtorvictim --require-exit-codes`，保持正常超时。以客程序自身的检查结果、真实退出码以及已采集事件作为证据。工具退出或清除宿主临时目录不代表 VFS、描述符或进程资源已在客体内回收。

### 3.7 结构对比与门禁

下列变量指向相应运行实际生成的 `capture.json`。特性门禁适用于确有相应事件的专项采集。

```powershell
node Compiler\Debugger\Tools\ztrace-diff.mjs --base $baselineCapture --head $currentCapture --check
node Compiler\Debugger\Tools\ztrace-gate.mjs --file $currentCapture --require-features
node Compiler\Debugger\Tools\ztrace-gate.mjs --file $corpusCapture --require-corpus --require-exit-codes
```

语料门禁与诊断特性门禁回答不同的问题。普通语料抓取不保证产生访存分组或带快照的故障；不要把它当作特性采集。

`ztrace-diff` 只比较结构：schema、命令集合/顺序、每条命令的 `error` 类别、事件码集合、报告段落集合和停机快照签名；不比较耗时和记录条数。`--check` 有结构差异返回 1。

`ztrace-gate` 调用 `ztrace-check`，并按开关检查特性段落或当前清单的语料覆盖。`--require-features` 检查 `memory batches` 的 `by service`/`core` 行、`gpu stages`/`phases`、`latest stops` 和至少一条 `Snapshot`。默认结果写到 capture 同目录的 `gate.json`。

## 4. 读一次结果

### 4.1 ztrace 采集

- `capture.log`：带时间戳的进度，包含 preflight、浏览器、启动、每条命令和清理。
- `capture.json`：当前工具写 `schema` `zeros.ztrace.capture/2` 和 `protocols`（ZBIN/ZCP3/ZKABI2），并保留浏览器原始报告及启动与命令的 `status`、`entries`、`faults`、`stops`。
- 命令对象包括 `windows`、`exitCode`、`exitCodeSource`、`exitEvents` 和 `outputCaptured`。网格观测的提示符时间与进程事件分别保留；不根据进程退出顺序推定 Shell 状态。
- `report.txt`：启动报告和每条命令报告的文本拼接。
- `capture.json` 可用仓库内校验器检查结构：

```powershell
node Compiler\Debugger\Tools\ztrace-check.mjs --file $currentCapture
```

校验器要求 `zeros.ztrace.capture/2`、ZBIN/ZCP3/ZKABI2 协议标识、结构完整的诊断以及成功命令的终端与 Shell 状态证据。缺失退出码的记录不能凭计时字段或诊断页计数判定成功。

`ZerOSDebug.faults()` 返回保留的故障历史。采集器把启动快照放进 `boot.faults`，命令记录按可获得的 trace 时间边界筛选并标注作用域；缺失记录或边界时不要据此断言无故障。结合实际 `At/Core/Index/Op`、栈及 `Window` 阅读。

成功命令包含 `completion=terminal-grid`、`exitCodeSource=shell-status`、`exitCode` 和原始 `report`、`entries`、`faults`、`stops`。`Records/Pending/Dropped` 来自诊断页，只表示记录数、待回复调用与丢失数。失败命令保留已取得的诊断并标注 `failureStage`。

`capture.log` 不写 `report` 正文，也不写 `entries` 明细；大对象只进 `capture.json`。

### 4.2 语料汇总与排错

先看 `corpus-summary.json` 的 `captured/completed/missing` 及每条退出码，再用 `capture.log` 和命令的 `failureStage` 定位超时。对应的 `capture.json` 保存 trace 状态、fault 和 stop；单独一个 `Pending` 值不能判断 Shell 是否已经完成。发现配对或源码证据缺失时，按 §3.5 用同一映像的有效侧车验证，不用旧报告中的位置代替。

## 5. 开关关闭测试

本 CLI 在一次性客根中写入 `boot/debug=01`，以采集诊断。`--probe-mode off` 仅关闭 PerfProbe，仍保留 trace。需要验证 Debug 总开关时，使用另外的独立临时客根和预览做关闭态检查；无需更改安装源或已有 NAS 的 `boot/debug`。

## 6. 失败处理

| 现象 | 处理 |
|------|------|
| preflight 失败 | 核对两个安装路径、ROM 校验和输出路径 |
| 启动或调试入口超时 | 查看 `capture.log` 判断是否已看到合成终端提示符；核对安装制品和浏览器 |
| 命令超时 | 根据 `failureStage` 区分回显、回到提示符、诊断采集、退出码标记 |
| `ztrace` 找不到浏览器 | 安装 Chrome/Edge，或用 `--chrome` 指定可执行文件 |
| 记录丢失 | 核对本次 `Capacity/Overwritten/Rejected/Dropped` 并保留诊断；不替换原负载 |
| `check` 失败 | 先修类型/lint，不跑批次 |
| 树里出现 `other spans` | 正常。没有父的 span 不强行归档；先确认它是否在命令窗口内 |
| `queue` 很高 | 先查监督核调度，不要先改服务实现 |
| 子 span 合计远小于父 | 父里仍有未记账执行段；写「未定位」，不要编原因 |
| `ztrace-corpus` 报语料与 `/bin` 不一致 | 先更新 `ztrace-corpus.json`，不要改 runner 跳过覆盖检查 |
| `ztrace-diff --check` 报结构差异 | 先确认是新增/删除事件或报告段落；只有确认是预期变更才更新基线，`--check` 不能当普通 diff 一直红着 |
| `ztrace-gate` 缺 `by service`/`phases`/`Snapshot` | 先确认采集确实有内存、GPU 和停机样本；没有样本不能伪造段落 |

## 7. 回归

- 先对变更项跑专项回归。语料有依赖时按 §3.2 一起选择实际前项，保留命令和超时设置。
- 全量验收核对完整覆盖和预期退出码。若有漏采，依据原采集日志区分超时、未重新同步和未调度，不能用名单勾选替代实际采集。
- 性能对比只比较相同时间窗口来源、载荷和配置；原始证据留在每次运行的输出目录。

## 8. 禁止

- 无人值守长时间跑批次。必须有日志、硬超时和明确的结束条件。
- 用单次最快值证明优化。
- 为了让报告好看而改 runner 的完成信号或超时。
- 在开关关闭时继续读旧 trace 页并当作当前样本。

## 9. 整根回归顺序

1. 构建编译器并运行 `node Compiler/Debugger/Tools/ztrace-perf-test.mjs`（需要 `Toolchain` 的 esbuild）。
2. 使用同源构建的独立安装根与 ROM，按 §2 指定只读输入。构建或 ROM 校验失败时先解决该问题。
3. 按 §2 设置路径，运行 `node Compiler/Debugger/Tools/ztrace-browser-test.mjs`。回归运行无害命令、语料子集、单个 perf 样本和已知 ROM 源码位置，删除原始采集，仅打印统计与诊断。

### 隔离 Chrome 小样本记录

| 检查 | 结果 |
|---|---|
| 独立采集，`modern-queries/Root` | `/bin/true`、`/bin/false` 的 Shell 退出码分别为 `0` 和 `1`；现行 capture 通过结构校验，命令记录数分别为 835、552。 |
| 语料，`resize-merge/Root` | `true,false` 子集通过 2 条，失败 0 条。当前清单有 198 条，本次未重跑全语料。 |
| perf，`resize-merge/Root` | 一个 `/bin/true` 样本，退出 `0`，`counter` 探针可用。没有可归属的 install span，程序耗时未计入；安装根也没有该命令的 `.debug` 侧车。 |
| 源码定位，`modern-queries/firmware` | 校验 `Bios` 与其侧车，CODE 基址参数 `0x1000` 下，`0x1010` 定位到 `Bios.obr:73`，拒绝不在指令边界的 `0x1011`。这是已知位置的离线校验，无需触发运行时故障。 |

### 语料覆盖复核

- `trace-rest-Npjg95` 的 101 条实际记录中，100 条取得完成证据，原 `printf hi` 在等候前台完成时超时。修正网格后，在 `resize-merge/Root` 和 `modern-queries/firmware` 上保留原命令、200 ms 逐键间隔和 45 秒期限，独立 Chrome 验证它退出 `0`，随后 `/bin/false` 退出 `1`。严格语料子集 `printf,false` 也通过 2/2，`complete=false`；未合并不同轮次的结果作为全量证据。
- 主线 `trace-all-ZsSAOV` 的原始 capture 用修正后的汇总重新计算：198 条中有 103 条记录、101 条完成、93 条通过，95 条未采集，首条漏项是 `nl`；`complete=false`。当前清单仍有 198 条，`resize-merge/Root` 中均可找到对应程序；与原汇总相比，预期退出码无变动。
- `resize-merge/Root` 上，`compress,fuser,kill,logname,mailx` 严格校验 5/5 通过。独立夹具检查包括 `fuser` 无持有者/有持有者分别退出 `1/0`、`logname` 无身份/有身份分别退出 `1/0` 及本地邮箱实际投递。明文输入存在时 `lex`、`tic` 仍各退出 `1`；`yes` 的帮助/非法选项分别退出 `0/1`。
- Shell 内建表与语料有 7 个同名项，均已显式调用 `/bin`；另外抽测 `echo,newgrp,pwd,umask`，4/4 通过。
- 首条漏项起的 `nl,nm,nohup,sh,time` 单独采集 5/5 通过。下半区抽测中 `write` 曾在打开旧设备路径时失败，现已迁至当前会话的 PTY。`m4` 已修复吞掉行尾的问题。长会话的 Shell 改为复用同步派生期间的临时存储。
- 2027-01-01：在监督态平台指令切换前，以独立 Chrome 和合成卷完成一次全量回放。198 条全部采到，198 条有提示符及独立退出状态，198 条匹配预期，未超时、未漏采、没有重复条目。该批保持每条 45000 ms 时限，完整调用启用 `--require-exit-codes`。它是迁移过程的基线；修改编译器、CPU 或客体映像后应在同源制品上重新采集。
