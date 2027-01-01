# 客机输入法：导入、查询和管理

## 导入 Rime 字典

准备一份自己的 UTF-8 `.dict.yaml` 文件。`ime` 导入的是 Rime 字典中的显式条目，不加载 `.schema.yaml` 或桌面 Rime 的配置。字典头以 `---` 开始、以 `...` 结束，必须有 `name`；正文默认按“词条、拼音编码、可选权重”用 Tab 分列。拼音使用小写 ASCII 字母，音节之间用单个空格或 `'`。例如，下面是一份最小的 `sample.dict.yaml`，正文中的空白是 Tab：

```yaml
---
name: sample
...
你好	ni hao	10
```

`import_tables` 中的逻辑名解析为根文件同目录下的 `<name>.dict.yaml`。缺失依赖或出现循环时，按诊断检查声明该依赖的文件、行和目标。可用 `columns` 声明列顺序；权重可为空，也可以是整数或百分比积分。`use_preset_vocabulary: true` 不支持；请提供带显式编码的条目。完整格式见[字典格式及诊断](./Engine.md#支持的字典格式及诊断)。

```sh
ime init ./sample.dict.yaml --name work
ime dict list
ime dict info work
ime dict check work
ime index verify work --sources
ime dict use work
ime scheme use pinyin
ime config set page-size 5
ime query "ni'hao" --dict work --page 1
```

- `init` 可以替换同名登记；只接受新别名时用 `ime dict add FILE`。别名默认取文件名去掉 `.dict.yaml`，`--name` 可另指定。逻辑表名默认也取文件名，若根文件头部 `name` 不同，用 `--table TABLE` 指定实际名称。
- 全局 `--state-dir DIR` 放在子命令前。未指定时依次取 `IME_STATE_DIR`、`$HOME/.ime`、当前目录的 `.ime`。相对路径按客机当前目录解析；索引默认存到状态目录的 `indexes` 下，可用 `--index-dir DIR` 单独指定。目录可创建末级，父目录需已存在。每个状态目录最多登记 32 个别名。
- `--rows N`、`--payload-mib N` 只覆盖本次导入预算。默认 262,144 行、32 MiB 词条和编码数据；持久默认值分别用 `ime config set row-limit N` 和 `ime config set payload-mib N` 设置。支持的上限分别是 4,000,000 行和 128 MiB，导入还受可用内存限制。
- 解析与校验阶段在 stderr 显示字节、行、检查和接收的条目数及依赖进度；构建阶段显示工作量进度条。宽度至少 60 列且能放下完整进度时，在原行刷新；重定向或过窄时按行输出。`files=3/3` 只表示三个文件已解析完。构建后还要写入和读回校验索引，看到 `published 别名 ...` 才表示已经发布。首次导入自动选中，检查 `ime status`，无需反复执行 `init` 或 `dict use`。

## 索引、方案及按键

- `dict check [ALIAS]` 重新读取并校验源字典。`index verify [ALIAS]` 校验已发布索引；加 `--sources` 再核对登记时保存的源文件元数据。旧索引没有来源清单时仍可离线查询，需要重建才能检查来源。`index rebuild [ALIAS]` 从登记的源显式重建，验证和重载不会隐式重建。
- 首次加载大索引会完整校验 IME1 并自动尝试保存验证结果。后续登录仍须有读取权限，服务会把索引读到 EOF，核对全部内容的摘要。只有账号、程序及其装载库、验证器版本与内容均匹配时才能复用结果。任何一项有变化、缓存缺失或接口不可用，都会重新完整校验。也可以在使用该词库的账号下执行一次 `ime index verify ALIAS` 预热；该命令始终完整检查 IME1，无需 YAML，不修改索引或登记。缓存写入失败不影响本次使用。
- `dict use ALIAS` 选择活动词库。`ime scheme list` 列出 `pinyin` 和 `ascii`；用 `ime scheme use pinyin` 开启拼音方案，`ime scheme use ascii` 选择英文直通。这里的方案是客机的输入方式，不是 Rime schema。选择词库或切回拼音会验证现有索引。
- `ime query PINYIN [--dict ALIAS] [--page N]` 只读索引并逐行输出候选，页码从 1 开始，最多第 256 页。`ascii` 方案下不能执行拼音查询。省略别名时，查询、词库详情、校验和重建使用活动词库。
- `ime config list` 查看配置，`ime config get KEY` 查看单项；`page-size` 默认 8，可设 1–32。默认 `toggle-key=Ctrl+Space` 切换中英文输入，`dict-key=Ctrl+Shift+D` 切换词库，`scheme-key=Ctrl+Shift+S` 切换方案。三者不能重复；修饰键按 `Ctrl`、`Alt`、`Shift` 顺序书写，主键用大写字母、数字、`Space` 或 `Tab`。
- 要改成单击 Shift，执行 `ime config set toggle-key Shift`。也接受 `shift`，保存为 `Shift`。用 `ime config get toggle-key` 查看，执行 `ime config set toggle-key Ctrl+Space` 恢复默认。配置会持久保存，并在当前终端的服务重载成功后生效；无须重新导入词库。
- 单独按下左或右 Shift，松开时切换一次。按住期间再按键、同时按左右 Shift、自动重复、鼠标操作、粘贴、输入法组合事件或失焦都会取消这次单击。密码等敏感输入不触发切换。独立 Shift 仅支持 `toggle-key`，词库和方案快捷键仍使用组合键。
- 在[允许组合的终端输入区](../Terminal.md#应用中的输入法)输入拼音。候选显示后，空格或 Enter 选第一项，`1`–`9` 选对应的可见候选，PageUp／PageDown 翻页，Backspace 删除拼音末尾，Esc 取消组合。`ime scheme use` 和 `ime config set` 可持久修改配置；键盘切换只作用于当前服务。
- `Ctrl+Shift+D` 会清空当前预编辑。只有一个已加载词库时直接沿用它；有多个词库时分段读取和验证下一个。期间终端仍可处理普通输入和输出，切换失败保留原索引。需要下次登录沿用选择时，用 `ime dict use ALIAS`。
- `ime dict remove ALIAS` 解除登记；如果删除的是活动词库，也会清除活动选择。加 `--purge` 会在提交登记后删除该登记引用的派生索引及生成目录，不删除源字典。旧代索引不会自动回收。

## 在当前终端启动与排查

正常登录后，登录 Shell 自动执行 `ime start --quiet`。重启系统后用同一账号登录，服务会读取保存的词库选择和已发布的索引。默认状态目录为 `$HOME/.ime`。无需再次执行 `ime init`、`ime dict use` 或把启动命令加进 `.shrc`。

登录后可以立即运行 `ime status`。`service=offered` 表示已送出连接，`service=loading` 表示当前终端正在准备索引。此时可继续使用终端，稍后再查。`service=running`、`dictionary=` 后是选中的别名、`index=ready` 和 `health=ok` 同时出现才表示词库就绪。`--quiet` 可用于 `start` 和 `restart`，会抑制启动消息。终端外的 `status` 只能查看持久设置，会注明未连接。

| 遇到的情况 | 怎么处理 |
|---|---|
| `service=not running` 或无法确认状态 | 回到发起启动的已登录前台终端，先查 `ime status`；确实没有服务再执行 `ime start`。`ime stop` 停止当前终端的实例；`ime restart` 先确认旧实例已停止或不存在，再送出新连接，随后仍需查状态。 |
| `service=loading` 或管理命令提示 `deferred` | 当前终端正在启动服务或切换词库。等待完成后重试管理命令，避免重复启动。如果切走了控制台，先切回原终端。 |
| `terminal closed the management stream before a complete reply (-32)` | 管理管道在完整答复前关闭。回到原终端复查 `ime status`，用 `ps -e -o pid,state,comm` 确认服务进程；单次查询失败不足以判断服务崩溃。保留现有索引。 |
| `catalog saved but live service reload failed (-110)` | `-110` 表示激活超时。若已经显示 `published`，用 `ime dict list` 确认 `*` 标出的活动词库。保留现有索引，不必再次导入。可在同一已登录终端运行一次 `ime restart` 让新服务读取它。`offered` 后大索引仍需加载、校验，等候后用 `ime status` 检查词库别名、`index=ready` 和 `health=ok`，不要连续重启。 |
| `health=catalog or index error` | 核对 `ime dict info` 和 `ime index verify` 的实际错误。仅在确定索引损坏后才执行 `ime index rebuild ALIAS`。重载失败时服务可保留上次可用索引，但会取消旧的预编辑。 |
| 发布前报目录同步失败 | 修复目标存储的目录同步能力，再重试原命令。如果报发布后持久性未知，先核对当前登记，再用 `ime index recover` 检查已登记索引并重新同步。恢复不会发布未确认的暂存文件，也不会重建索引。没有已提交的登记时，明确重新执行 `init`。 |
| 强制终止写入后提示状态目录锁定 | 确认没有写入者后，再清理状态目录中遗留的 `.lock` 目录，然后重试。 |

退出码：`0` 为成功，`2` 为用法错误，`3` 为服务连接、启动或控制失败，`1` 为其他失败。`3` 不一定表示持久设置未保存。

## 离线回归

在主仓根目录运行：

```sh
node Toolchain/ime-cli.test.mjs --load-deadlines
node Toolchain/ime-cli.test.mjs --memo
node Toolchain/ime-cli.test.mjs --switch
node Toolchain/ime-cli.test.mjs --progress
node Toolchain/ime-engine.test.mjs
node Toolchain/ime-cli.test.mjs
node Toolchain/ime-cli.test.mjs --activation
node Toolchain/ime-cli.test.mjs --scale
```

`--switch` 检查单词库不重读、多词库切换、失焦撤销和损坏回滚。`--memo` 在独立客机实例中使用跨摘要块的合成 IME1，比较完整验证和复用的执行片数，同时检查重启、短读、同尺寸损坏、记录异常和接口缺失。`--load-deadlines` 使用模拟时钟检查大索引持续推进、单轮超时、票据重放、总时限和进度换行。`--progress` 同时检查大文件的进度输出，使用三份临时字典和 48 MiB 的注释填充，保留少量有效条目，验证连续刷新时的堆用量、索引发布、锁释放、来源核验和查询。

大样本命令使用仓库的默认 `Compiler/ObrCompiler/obrc`（Windows 为 `obrc.exe`），编译实际 IME CLI 和依赖库，并在 `ZbinRuntime/Zcp3Core` 执行。每次在系统临时目录下创建独立工作区；也可将 `IME_TEST_WORK` 指向**已存在的树外**目录。正常结束或断言失败时自动清理该次工作区，包括生成词表、目录、索引与编译产物；外部强制结束进程时可能需手动清理 `ime-cli-test-*` 中对应的工作区。无需下载数据。

大样本含 105,004 条，三个乱序表有 2,379,749 字节；根表通过两条路径依赖同一个叶表，并断言该表只导入一次。CLI 通过 SQ/CQ 读写树外文件，创建新 guest 实例后用持久索引查询。常驻服务通过 ZIM1 请求检验候选、重载、切换，以及同尺寸替换和损坏恢复；完整的小样本还覆盖 PTY 交接、短读短写和 256 次重载。测试输出按阶段给出实际进度、读写字节、延迟分位和最差样本。宿主文件写入、文件 flush 和 rename 使用本地文件系统；目录同步等由测试传输层应答。因此这是 CLI 和引擎的离线证据，不是 NAS 断电恢复、浏览器或真实终端期限的实测。

`Init phases` 以客机 stderr 的最后一条解析、构建进度及文件操作为界计时；`stagedValidation` 为暂存索引读完关闭到索引 rename 之间的时间。`Scale PASS` 中的 CLI 查询含独立 guest 加载和验证；常驻按键耗时从发送 ZIM1 按键到收完答复。同映像重载逐次计量，包含完整文件读取，并断言其 ZCP3 指令数少于冷启动的一半。P50/P95/P99 使用最近秩；小样本的高分位可能等于最大值。`peakMapped` 和 `residentPeakMapped` 是单 guest 同时申请的匿名映射字节数（不含堆、栈、页对齐余量或宿主内存）；`nodeMaxRssKiB` 是整个 Node 测试进程的 RSS 峰值。

### 105,004 条主树实测

2027-01-01，Windows、Intel Core i7-14650HX、Node v26.8.1、默认 obrc 1.0.0（ZCP3）。三个源表为 784,165 / 795,304 / 800,280 字节；Obr 报告 `lines=105018 checked=105004 accepted=105004 files=3/3`。发布写出并读回 6,537,340 字节的 IME1；来源清单 196 字节，目录清单 146 字节。导入映射峰值 42,991,648 字节；双缓冲常驻映射峰值 13,074,680 字节。优化前后的落盘索引 SHA-256 相同：`38c44bbc532d18ce4a93bdbff8a6e40a5ef2a2cbd523f561f553f07c8d2a929e`。

| `ime init` 阶段 | 优化前基线 | 优化后复跑 |
| --- | ---: | ---: |
| 解析与行校验 | 15.35 s | 7.83 s |
| 构建 | 78.27 s | 24.29 s |
| 保存与发布 | 36.40 s | 5.97 s |
| 其中：暂存写入与 flush / 读回 | 369 / 188 ms | 200 / 77 ms |
| 其中：读回后完整校验 | 35.81 s | 5.68 s |
| 合计 | 130.02 s | 38.10 s |

两列是同一合成载荷在不同时间运行的墙钟观测，主机负载会影响比较；解析路径未改。原先的主要耗时在乱序归并和读回后的逐结构验证。归并现在复用未推进一路的排序键，验证使用整段拼写比较、批量叶项和共享的排名规则。常驻重载仍读完整个文件，但全字节与活动映像一致时会复用其验证结果。需要完整验证的冷启动、不同映像切换和独立 CLI 查询仍可能耗时数秒。

| 优化后延迟 | 样本数 | P50 | P95 | P99 | 最差 |
| --- | ---: | ---: | ---: | ---: | --- |
| 独立 CLI 查询 | 5 | 4.714 s | 5.356 s | 5.356 s | 5.356 s，`nihao` 第 256 页 |
| 常驻候选按键 | 169 | 1.464 ms | 2.390 ms | 2.697 ms | 4.132 ms，`n` |
| 常驻同映像重载 | 8 | 71.87 ms | 87.56 ms | 87.56 ms | 87.56 ms（其中读 82.07 ms） |

冷启动 4.95 s，约 2.04 亿条客机指令；最慢的同映像重载执行 480,960 条客机指令。切换到小词库的 CLI / 常驻重载分别为 27.16 / 3.64 ms；切回大词库为 5.36 / 5.59 s。翻转索引体内一字节后，常驻在 1.03 s 内返回错误，旧索引仍可查；重建用时 55.69 s，`index recover` 用时 6.76 s，随后重载与活动映像相同的新代用时 64.13 ms。完整场景 160.35 s（编译后开始计时），Node RSS 峰值 244,612 KiB。

## 既有小样本记录

在仓库根运行 `node Toolchain/ime-cli.test.mjs`。隔离 CLI 用例导入带依赖的合成字典：`ime dict check first` 报告 4 条、2 个文件，`ime index verify first --sources` 确认 2 个源未变；`ime query "ni'hao"` 依次返回“合成”“第二”“前缀”。执行 `ime config set page-size 1` 后，`ime query nihao --page 2` 返回“第二”。套件还覆盖 `ascii`/`pinyin` 切换、索引损坏重建、`ime index recover`、服务投递、状态、重载、重启及失败恢复。登录、实际键盘、候选绘制和 PTY 交接见[浏览器验收](../Terminal/Verification.md#整机交互)。
