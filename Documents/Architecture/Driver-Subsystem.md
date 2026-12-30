# 驱动子系统架构：DeviceBus v1 / drvman / InputHub

本文描述当前实现，而不是提出新协议。核心代码位置：

- 共享布局与宿主页面：`ZerOS-PRO/Hardware/DeviceBus/Config/DeviceBusLayout.ts`、`Host/DeviceBusPage.ts`、`Host/DefaultVirtualInput.ts`
- 内核服务：`ZerOS-PRO/Kernel/Drv/devicebus.mr/.obr`（170）、`inputhub.mr/.obr`（171）、`drvman.mr/.obr`
- 驱动侧库：`Compiler/ObrCompiler/lib/obr/drv.mr/.obr`（只经服务 170/171 交互）
- 输入驱动：`Driver/Input/kbd.obr`、`mouse.obr`、`inputdev.obr`
- 构建与清单：`Toolchain/Build/Plan.mjs`、`ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs`、`Toolchain/Build/ZbinSupport.mjs`

## 1. 分层与通用性约束

- **内核不解析硬件专用协议**：DeviceBus 只提供通用槽描述、资源掩码和原始字节环；InputHub 只识别标准线格式帧类型（kind 1 = 键盘 ZKP2，kind 2 = 指针 ZPP2）并做通用范围/UTF-8 校验。它不知道某个具体键盘/鼠标/合成设备的厂商协议细节。
- 设备驱动是独立 `.zo` 映像，通过 `obr.drv` 的服务封装完成槽发现、mailbox 认领、输入端点接入和状态交接；驱动不直接写共享页固定地址。当前产品默认 `build-guest`（legacy 后端）把三个输入驱动编成 ZPB1 `.zo` 并由 `loaderInstallDriver` 作为旧 flat 驱动装载运行；编译器/打包链同时支持 `-zbin -driver` 产出 ZBIN `kind=3` 驱动映像（`--zbin` 全量/增量构建、`.drvmeta` 索引与缓存 bundle 校验），但该 `kind=3` 路径当前只用于编译/打包/格式验证：`Driver/Input` 源码和 `obr.drv` 按位地址 home 窗与 legacy KABI 服务号书写，而 ZBIN 客运行时采用字节地址与 96 B ZKABI2 信封 `svc`，不映射旧位地址 home 窗，也未桥接旧服务 57/170/171 等；`--bit-address-memory` 只影响内存助手步长/内联，不改变 `svc` ABI 或客地址空间映射，因此在保持 ZBIN 格式/ABI 与硬件协议登记表不变的前提下，ZBIN `kind=3` 输入驱动不能直接在当前产品运行时执行。
- `drvman` 不包含设备专用匹配代码：它只读取 `/drivers/drivers.index` 与 `.drvmeta`，按元数据中的 `class`/`vendor`/`device`/`protocol` 通配规则匹配 DeviceBus slot 描述。
- 旧服务 46/55/56/57 只作为兼容入口保留在 `drvman`/`dispatch`，旧 `--legacy` 构建后端保持冻结语义。协议登记表、ZBIN 格式/ABI 不因驱动子系统改动。
- `kbd`/`mouse`/`inputdev` 已不再依赖已撤销的旧输入状态服务 58/59/62/64/72/83。
- 驱动空闲时以 `yield` 停驻核心，不进行纯忙等，也不依赖定时器轮询驱动；宿主输入、DeviceBus 热插拔或 mailbox 写入会把 CPU 查询字段 21（主机注意力序号）递增并唤醒监督核。监督核给用户核记下待处理标记 `dispatchNoteHostAttention()`，由 `dispatchResumeYielded()` 重新调度已让出的核心；事件落在运行中核的 `recv` 之后、`yield` 之前时保留标记，等该核让出并唤醒监督核后再补调度一次。输入驱动不再有累计 `yield` 后 `dwell(1)` 的自旋退避。

## 2. DeviceBus v1 共享布局

共享监督页覆盖旧输入环加 DeviceBus：

- 旧键盘环起点 bit `676000000`，旧指针环终点 `704646784`。
- DeviceBus 紧接旧环之后，基址 bit `704646784`（也是 `DeviceBusBaseBits`），长度 `2097152` bits = `262144` B（256 KiB），终点 bit `706743936`；整页 `3842992` B，DeviceBus 页内字节偏移 `3580848`。
- 所有地址按位寻址，相邻八位组相距 8 位；头部/槽/邮箱中的 64 位字段为小端。

### 2.1 头部与槽表

DeviceBus 基址处：

| 字段 | 位偏移 | 宽度 | 语义 |
| --- | ---: | ---: | --- |
| Magic | 0 | 8 B | `0x32534244`（`DBS2`） |
| Version | 64 | 8 B | `1` |
| SlotCount | 128 | 8 B | 固定 `16`（`DeviceBusMaxSlots`） |
| HotplugSeq | 192 | 8 B | 每次成功插入/更新/替换/移除递增 |
| Reserved | 256..1023 | 96 B | 保留清零 |

槽表从基址 `+1024` bits 开始，共 16 槽，槽步长 `4096` bits（512 B）。槽内位偏移：

| 槽字段 | 槽内位偏移 | 宽度 | 说明 |
| --- | ---: | ---: | --- |
| Generation | 0 | 8 B | 该槽安装/更新代次；更新、替换、移除递增 |
| State | 64 | 8 B | `0=empty`，`1=present`，`2=error` |
| ResourceMask | 128 | 8 B | bit 0 = `Mailbox`（`1`） |
| Reserved | 192 | 8 B | 保留 |
| ClassName | 256 | 64 B | NUL 填充；满 64 字节时无结尾 NUL |
| Vendor | 768 | 64 B | 同上 |
| Device | 1280 | 64 B | 同上 |
| Protocol | 1792 | 64 B | 同上 |

宿主动态设备 API（`DeviceBusSeat.ts`/`DeviceBusPage.ts`）：`registerExpansionDeviceSlot`、`updateExpansionDeviceSlot`、`replaceExpansionDeviceSlot`、`removeExpansionDeviceSlot`、`hotplugExpansionDevice`。校验失败（槽越界、空 class、字符串超过 64 字节、负 resourceMask 等）不推进 `hotplugSeq`；冲突返回 `occupied`，已移除再移除返回 `absent`。更新/替换/移除会推进 generation 并重置该槽 mailbox 头部与环指针。

### 2.2 槽 mailbox 与 H2G/G2H 环

mailbox 区从基址 `+131072` bits（+16384 B）开始，槽步长 `98304` bits（12288 B）。每个槽 mailbox：

- H2G 环基址 = 槽 mailbox 基址 `+0` bits。
- G2H 环基址 = H2G 之后 `+33792` bits（4224 B）。规范文本中的名义偏移是 `+32768` bits，但该值会与 H2G 数据尾部 128 B 重叠；实现和宿主对齐采用 `+33792` bits（1024 bits 头 + 4096 B 数据），对应 `DeviceBusMailboxBit.SecondRing=33792` / `ContractSecondRing=32768`。
- 每个环头部 128 B：`Producer` +0 bits、`Consumer` +64、`Generation` +128、`Overflow` +192；数据区从 `+1024` bits（+128 B）开始，容量固定 `4096` B。
- 环使用单调递增的 64 位 producer/consumer 计数器，按 4096 取模写入；`Generation` 必须等于槽当前 generation，否则宿主和客机读写都返回 stale；槽代次变化时环头清零重置。
- `Overflow` 由写满时置 1；客机侧读/写检测到 overflow 或计数损坏时按方向重置环并报告错误，避免永久卡死。

## 3. 服务 170/171 窗口契约与错误码

`obr.drv` 把调用者窗口起点 `home` 的以下位偏移作为窗口字段：

- `+64` op，`+128` arg0，`+192` arg1，`+256` arg2，`+320` arg3（均为相对 `home` 的位偏移）。
- 数据区固定在 `home + 131072` bits，第 `i` 个字节位于 `home + 131072 + i * 8`。
- 内核先检查 `pid` 与窗口头可访问性，再按操作检查描述块/数据区范围；越界/不可访问返回 `-14`。

通用返回值/错误码：

| 值 | 含义 |
| ---: | --- |
| `>0` | 成功且带句柄/字节数/端点句柄等结果 |
| `0` | 成功（无额外结果） |
| `-2` | 目标/句柄不存在 |
| `-3` | `obr.drv` 侧拿不到调用窗口（`window()` 失败） |
| `-11` | 暂无数据、环/队列满或 overflow 后重置，调用方应重试 |
| `-12` | 内核表容量耗尽（claim/binding/endpoint 或实例表满） |
| `-13` | 无权限/代次失效/claim 失效或对象已 stale |
| `-14` | 参数中的 pid/home 非法或窗口/数据区不可访问 |
| `-16` | 同一 slot/generation 的 mailbox 已被其它 pid 独占 claim |
| `-22` | op/参数/帧格式非法 |

### 3.1 服务 170（DeviceBus）

| op | 名称 | 窗口参数 | 行为与返回 |
| ---: | --- | --- | --- |
| 0 | SlotCount | 无 | 头部有效返回 `16`，否则 `0` |
| 1 | SlotGet | arg0=`slotIndex`（0..15） | 头部/slot 不存在返回 `-2`，否则把 288 B 描述块写到 `home+131072`：slotId `+131072`、generation `+131136`、state `+131200`、resourceMask `+131264`、class `+131328`、vendor `+131840`、device `+132352`、protocol `+132864`（字符串各 64 B），返回 0 |
| 2 | Claim | arg0=`slotId`，arg1=`generation`，arg2=`resourceKind` | 仅 kind=`1`（mailbox）、槽 live（state=1）、代次匹配且 resourceMask bit0 置位时分配 claim；同一 slot/generation 对 mailbox 独占：同 pid 重复请求幂等返回原句柄，其它 pid 返回 `-16`；返回正 handle；错误 `-22/-2/-13/-16/-12` |
| 3 | Release | arg0=`handle` | 仅持有 pid 可释放；未知 `-2`；错误 pid/代次失效/槽已失效 `-13`；成功 0 |
| 4 | Current | 无 | 优先返回 drvman 预绑定（`deviceBusBindTask`）的 slot/gen，否则返回该 pid 最大 handle 的活跃 claim；写 slotId `+131072`、generation `+131136`、class `+131328`（96 B 窗口），无绑定/claim 返回 `-2` |
| 5 | Recv | arg0=`handle`，arg1=`maxBytes`（0..4096） | 从 H2G 环复制最多 `maxBytes` 到 `home+131072`，推进 consumer，返回字节数；无数据/overflow 返回 `-11`，代次错误 `-13`，`maxBytes=0` 返回 0 |
| 6 | Send | arg0=`handle`，arg1=`length`（0..4096） | 把 `home+131072` 的 `length` 字节写入 G2H 环，推进 producer，返回 0；环满 `-11`；长度 0 返回 0；G2H 代次或计数损坏返回 `-13` 并重置该环 |

claim 表最多 64 项，pid 退出或槽代次失效后由即时退出钩子/refresh/claim check 清理，stale 表项可在表满时回收复用；同一 pid 可同时持有多个不同 slot 的 claim，`Current` 取最大活跃 handle。设备绑定表最多 32 项，由 `drvman` 在调度驱动前预绑定子任务。

### 3.2 服务 171（InputHub）

| op | 名称 | 窗口参数 | 行为与返回 |
| ---: | --- | --- | --- |
| 0 | Attach | arg0=`kind`（1 键盘 / 2 指针），arg1=`slotId`，arg2=`generation` | 要求该 pid 对 slot/gen 持有有效活跃 DeviceBus claim，否则 `-13`；分配端点（最多 64）返回正 handle；同 pid/slot/generation/kind 重复 attach 幂等返回原 handle；非法 kind/slot `-22`；容量满 `-12` |
| 1 | Submit | arg0=`endpoint`，arg1=`length`，数据在 `home+131072` | 校验端点 pid 与 claim 仍有效（否则 `-13/-2`），按 kind 校验长度和完整线格式帧（非法 `-22`），写入该 kind 的独立队列；成功 0；队列满（64 帧或 65592 B）返回 `-11` |
| 2 | Close | arg0=`endpoint` | 持有 pid 关闭端点返回 0；非持有者 `-13`，未知 `-2` |
| 3 | ActiveCount | arg0=`kind` | 先清理失效端点，再返回该 kind 当前活跃端点数；非法 kind 返回 0 |

帧校验规则：

- 键盘 ZKP2：长度 `56..65592`；56 B 头含 7 个 u64：`0<sequence<=2^53-1`、`0<=time<=2^53-1`、`0<seat<=2^53-1`、`key` 0..65535、`action` 1..6、`modifiers` 0..15、`textLength` 0..65536 且必须等于 `length-56`；action 1..3 要求 `key>=1` 且无文本；action 5 要求文本非空；action 4/5 携带文本时必须是严格 UTF-8；action 6 必须无文本。
- 指针 ZPP2：固定 96 B；`0<sequence<=2^53-1`、`0<=time<=2^53-1`、`pointer` 1..32、`1<=output,epoch<=2^53-1`、`buttons<=2^53-1`；坐标/增量字段按有符号 64 位范围保留。
- 队列按 kind 独立，队头读取接口为 `inputHubFrameLength(kind)`、`inputHubFrameGetOctet(kind,index)`、`inputHubFrameGet64(kind,offset)`、`inputHubFrameDrop(kind)`，供内核键盘/控制台消费者使用。

端点生命周期与旧环抑制：

- 任一 kind 首次成功 Attach 时 `inputHubModeActive(kind)=1`，同时清空该 kind hub 队列并把旧输入环 `consumer=producer`、`overflow=0`（丢弃旧积压），内核控制台改为只消费 hub 队列。
- 最后一个端点 Close、进程退出或 claim/slot 代次失效后，该 kind 回到 `inputHubModeActive(kind)=0`，再次把旧输入环 consumer 对齐到 producer 以丢弃 hub 期间旧积压，然后恢复旧环轮询。键盘/指针两种 kind 互不影响。

## 4. 驱动清单、打包与缓存

### 4.1 `.drvmeta` 与 `drivers.index`

`Plan.mjs` 的 driver 目标携带 `driverMeta`（`module`、`version`、`abi=1`、至少一条 `matches`、可选 `provides`），构建在镜像根输出：

- `/drivers/kbd.zo.drvmeta`
- `/drivers/mouse.zo.drvmeta`
- `/drivers/inputdev.zo.drvmeta`
- `/drivers/drivers.index`

`.drvmeta` 为 UTF-8 LF-only、末尾 LF：

```text
obr-driver-meta 1
module kbd
version 1.0.0
abi 1
match class=input.keyboard protocol=ZKP2
provides input
```

`match` 行以空格分隔 token `key=value`，key 仅允许 `class`/`vendor`/`device`/`protocol`，`class` 必填，`*` 为任意长度通配；多条 `match` 为 OR，同一行多个 token 为 AND。`module`/`version`/`abi` 各出现一次，`version` 为 `x.y.z`（每段 1..6 位数字），`abi` 为 1；`provides` 可出现多次。

`drivers.index` 每行一个相对 `/drivers` 的 `.drvmeta` 文件名，去重、按字节序升序、LF 结尾；禁止绝对路径、`/`/`\`、NUL、`.`/`..` 和非 `.drvmeta` 后缀。

### 4.2 构建路径与缓存

- 目标清单：`Plan.guestTargets` 为 `kbd`/`mouse`/`inputdev` 设置 `driver:true`、`driverMeta` 与 `driverMetaOutput=<output>.drvmeta`；输出目录为客根 `ZerOS-PRO/Hardware/Nas/Root/drivers`（或自定义计划的目标输出目录）。构建只读 `Resource/Bin` 源文件，拒绝把任何构建/清单文件写进 `Resource/Bin`。
- 产品默认（不传 `--zbin`/`--serial`）对非内核目标走 `--legacy`，因此 `/drivers/*.zo` 运行时驱动是 legacy ZPB1；只有显式 `--zbin`（全量或增量）才给 driver 目标追加 `-driver` 产出 ZBIN `kind=3`。当前 ZBIN `kind=3` 驱动用于编译/打包/缓存/provision 校验，不用于可运行客根；需要运行输入驱动时保持产品默认 legacy 构建。`--serial` 同样走 legacy 串行路径。
- 正式 `/drivers` 只安装产品驱动：`nic-v1.zo`、`inputdev.zo`、`kbd.zo`、`mouse.zo`、`gpu.zo`（其中带 `driverMeta` 的输入驱动附 `.drvmeta` 并进入 `drivers.index`）。`Driver/Test/*.obr` 是加载/失败隔离/handover/flat 兼容测试夹具，不进入默认 `guestTargets`、不写入正式 `Root/drivers`；需要它们的测试应在临时 Root 中单独编译。`build-guest` 会清理历史构建遗留在 `Root/drivers` 的这些夹具文件。
- `build-guest` 全量/ZBIN `--full`、非 ZBIN legacy 全量、legacy/ZBIN 增量命中与非命中、`--serial` 均产出 `.drvmeta` 与索引；临时 `*-check`/`temporary` 目标只写系统临时目录且不进入索引。
- ZBIN 增量构建把主输出及 `.drvmeta`/`.debug`/`.obrmeta` 作为同一 artifact bundle 存入 `.cache/zbin`。缓存 key 覆盖 ZBIN 格式身份、编译器/链接器身份、目标 id/kind、全部编译/链接 flags（含 `-driver`、`-flat`、`-debug` 等）、include 路径、源文件与传递头/清单/impl 摘要，以及 `options.driverMeta` 和输出 basename；修改 `driverMeta` 或源码/编译选项都会换 key。
- 命中时 `validateZbinArtifactBundle` 校验主映像 kind、`.debug`（如要求/存在）、`.drvmeta` 严格 schema、重复 artifact、缺失必需 sidecar 和未知/不匹配 primary 的 sidecar；损坏条目自愈重建。物化缺少 `.drvmeta` 的 bundle 时清除同路径遗留的 `.drvmeta`。
- legacy 链接缓存键覆盖对象、link flags、include 路径、头/清单/impl 摘要、linker 身份、目标 id 和 `driverMeta` 摘要；命中/非命中后都会按目标 `driverMeta` 重写 sidecar；`writeDriversIndexes` 只扫描当前非临时 driver 目标的输出目录：要求预期 sidecar 存在、UTF-8/schema 合法且与目标元数据一致，删除同目录中不再属于当前目标的遗留 `.drvmeta`，再写排序 LF-only 索引。预期 metadata 缺失或损坏会让构建失败而不是产出坏索引。
- 清单与缓存说明的更多细节见 `Toolchain/Build/ZBIN-BUILD-CACHE.md`。

## 5. drvman 匹配与生命周期

`drvManagerInit()` 在 `start.obr` 初始化 DeviceBus 后加载 `/drivers/drivers.index`，随后由 `dispatch.obr` 每轮 `dispatchBreak()` 后调用 `drvManagerPump()`。

### 5.1 索引与元数据解析

- 读取 `/drivers/drivers.index`（最大 64 KiB，最多 32 条 metadata）；空文件视为无驱动；每行 trim 后必须为相对 `.drvmeta` 文件（长度 9..256，禁止绝对路径、`..` 段和控制字符），拼接 `/drivers/<rel>` 读取（最大 64 KiB）。
- `.drvmeta` 首行必须为 `obr-driver-meta 1`；`module`（<=64）、`version`（x.y.z）、`abi=1` 各一次，至少一条 `match`；未知 key、重复字段或非法 match 行导致该 metadata 被跳过，不影响其他条目。
- 槽匹配：`drvMetaHitsSlot` 先要求 slot 存在（state=1）且 `resourceMask` 含 mailbox 位（bit0），再逐条评估匹配行；全部 token 在对应 slot 字段上按通配模式匹配，多行 OR。按索引顺序选择第一个匹配 live slot 的 metadata；没有 mailbox 能力的槽不会拉起驱动。

### 5.2 插拔、重启与失败状态

- `hotplugSeq` 变化时重新加载索引；槽更新/替换会推进 generation，`drvPumpStopping` 先处理停止状态，再由 `drvReconcileSlots` 比较 owner 实例记录的 generation 与槽状态，不匹配时对运行实例发 SIGTERM 停止（或释放未运行/failed 实例），新代次槽由新实例重新匹配启动。
- 实例状态：`0=待启动`、`1=运行`、`2=停止中`、`3=failed`；预绑定 `deviceBusBindTask(child, slot, generation)` 在子任务首次调度前写入，驱动通过 `current` 优先拿到。
- 停止宽限：先发 SIGTERM（15），`DrvStopTimeout=2ms` 后 SIGKILL（9）并撤销旧 pid 的 DeviceBus claim/InputHub endpoint，再等 `DrvKillTimeout=2ms` 持续 SIGKILL 直到进程回收。
- 进程退出由 `serviceProcessExit` 调用 `drvProcessExit(pid)` 即时撤销该 pid 的 claim/绑定/输入端点并同步实例状态，避免 pid 复用后旧句柄/端点复活；手动 stop/term/restart/load/rollback 会先标记受管实例为持久停止，避免退出后自动重生。
- 运行中退出且槽仍 live 时，按 `DrvRestartDelay=1ms * retries` 退避重启，最多 `DrvRetryMax=3` 次重试；健康运行满 20 ms（`DrvHealthyTime`）后清零重试计数；超过上限进入 `failed` 并保持占槽隔离，不再自动拉起。槽移除/代次变化则直接释放实例。
- 启动时 `drvSpawnExec` 从核心 4..15 选择可调度核，经 `loaderInstallDriver` 装载（格式上接受 ZBIN kind=3 或旧 PIE/flat 驱动；当前产品默认 `/drivers` 使用 legacy ZPB1 输入驱动，ZBIN kind=3 驱动路径仍受上述 ZKABI2/字节地址运行时限制），设置窗口/根能力/空 cwd/umask，登记实例后调度；实例表上限 32。

### 5.3 handover 服务 57

- 驱动进程 `SIGTERM` 时通过 `obr::os::svc(57)` op=1 写入（窗口 `home+131072`，长度 `home+128`，0..256 B），启动时 op=2 读取（返回长度写回 `home+128`），op=3 清除。
- 存储槽按调用者驱动身份分槽，最多 16 项：受管驱动使用 `path#slot#generation` 隔离同路径多实例与新旧代次，非受管/旧调用者使用 `path` 或默认空 key；同时把写入镜像到默认空 key 槽，兼容旧 `drv state`/无注册路径调用者读取默认槽的语义；清除时同时清身份槽和默认槽，表满时轮换淘汰最旧槽位。
- 兼容长度：`kbd` 32 B（events/base/line/col），`mouse` 8 B（events），`inputdev` 24 B（frame/x/y）。同一 slot/generation 的受管驱动重启读取上次交接状态，新代次槽不会继承旧设备 handover。

### 5.4 旧服务 46/55/56/57 兼容

- **46 `drvSpawnFlat`**：窗口 `home+16384` 为计数路径（长度 + 逐字节，按 8 位间隔），`home+576` pin 核；派生无管理 flat 驱动，返回 pid/core/origin 到 `home+192/+256/+320`。错误遵循窗口访问/路径校验（`-14/-22` 等）。
- **55 `drvRestartDriver`**：同样按计数路径；`home+128` 为旧 pid，旧进程存活时 SIGKILL 并撤销其 DeviceBus/InputHub 资源，再派生新驱动，返回新 pid/core/origin。
- **56 `drvManage`**：旧 CLI 管理入口，保留 op 1..12：1 加载路径（保留旧进程），2 杀指定 pid（SIGKILL+撤资源），3 加载并替换旧 pid（无 force 时先 SIGTERM 返回 12；force=1 直接 SIGKILL；op6 等价 op3+force），4 回滚历史（`home+2112` 层级 1..3），5 列出运行实例文本（最多 8192 B），6 立即替换，7 读取当前路径，8 SIGTERM 指定 pid，9 最近 pid，10 活跃计数，12 强制重载当前路径；`home+2048` 为 force 标志，未知 op 返回 `-22`。
- **57 `drvHandover`**：见上节；无窗口访问/非法 op/长度返回旧式正数错误 `2`，保持旧调用者契约。

## 6. 默认虚拟输入双发布与旧环回退

- 宿主 `BoardDispatch` 对每个键盘/指针输入帧同时执行两路发布：一路写入原 `InputWirePublisher` 旧 ZKP2/ZPP2 环（保持固件/无驱动回退语义），另一路调用 `publishVirtualKeyboardFrame`/`publishVirtualPointerFrame` 写入 DeviceBus 默认虚拟设备 slot 0/1 的 H2G mailbox。
- 默认虚拟设备由 `bootDeviceBus`/`ensureDefaultVirtualInputDevices` 安装：slot 0 `input.keyboard`/`ZKP2`，slot 1 `input.pointer`/`ZPP2`，`resourceMask=1`，vendor=`ZerOS`。只补从未使用（state=empty 且 generation=0）的固定 slot；运行期被移除或替换为别的设备不会自动抢回。
- 设备/驱动打包元数据（`.drvmeta`、`drivers.index`）的格式、构建路径和缓存校验细节见第 4 节和 `Toolchain/driver-package.test.mjs`。
- H2G mailbox 发布前校验帧格式、slot class/protocol/resourceMask 和 generation；`<4 KiB` 常规帧同步直写，超过 4 KiB 的键盘帧按 4096 B ring 容量分片写入，剩余部分进入最多 8 MiB 的待发队列，由宿主 1 ms 定时器在客机消费腾出空间后继续 flush；generation 变化或 slot 失效会清空待发队列并停止投递（返回 `false`）。指针 96 B 固定帧同样校验后发布。
- 旧环始终保留并继续接收同一帧：当 DeviceBus 默认设备不存在/被替换，mailbox 发布返回 `false`，旧环发布仍成功，内核没有 hub 端点时控制台继续消费旧环；有活跃 InputHub 端点时内核按第 3.2 节抑制旧环并只读 hub 队列。没有 hub 端点时旧环与 mailbox 双写不导致重复输入，因为内核只选择其中一路消费（hub 激活时旧环被对齐丢弃）。

## 7. 性能验收口径与阈值

以下是门禁检查口径；测量结果一律以测试实际 stdout 为准，不把设计估算写成实测值。最终端到端报告应记录每次运行的 p50/p95/p99/max、样本量与运行环境。

| 路径 | 测量脚本/方法 | 指标 | 阈值 |
| --- | --- | --- | --- |
| 默认虚拟输入发布、mailbox 可见性、旧环+DeviceBus 双发布 | `node Toolchain/driver-host-bus.test.mjs`；预热 80 帧后统计，nearest-rank 分位数，输出 `driver-host-bus perf` JSON | p50/p95/p99/max（ms） | 各数据路径 p99 ≤ 1 ms |
| 控制面切换：热插拔插入/更新/移除、回退切换、bus 重启初始化默认设备 | 同脚本，预热后各统计；bus 重启样本数较少（8 次）仅作冒烟/上界 | p50/p95/p99/max（ms） | 热插拔/回退/重启 p99 ≤ 5 ms |
| 内核热路径：200 次 recv(H2G)+submit(171) 与 200 次 close/attach 回退切换 | `node Toolchain/obr-driver-kernel.test.mjs`；NativeRun 3 次取中位数，打印 wall/CPU 每 op | CPU μs/op、wall 中位数 | 旧 NativeRun 夹具 CPU/op < 5 ms；用于回归而非替代集成 E2E |
| mailbox 路径模型：流式重组/校验/generation stale | `node Toolchain/driver-package.test.mjs`；1500 帧样本 | p50/p99/max（ms） | p99 < 1 ms |
| 端到端驱动输入目标与控制面（真实 3 次隔离启动） | `node Toolchain/driver-e2e.test.mjs`（已注册在 `Toolchain/package.json` test 脚本）；真实 Board worker/DeviceBus/`.zo` 驱动/InputHub/console 路径 | p50/p95/p99/max（ms），含样本数与测量边界 | 默认虚拟输入目标 mailbox 可见性（`sendKeyUp` → Board worker 处理 → DeviceBus slot 0 H2G producer 前进）p99 ≤ 1 ms；活跃热插拔插入/更新/移除周期（经真实 Board worker、无匹配驱动元数据）p99 ≤ 5 ms；完整 legacy 壳字形 UX 作为回归观测报告 p99 ≤ 50 ms / max < 1000 ms（不作为驱动目标布局的 1 ms 门禁） |

测量时避免把编译/首次 JIT/文件 I/O 混入热路径；记录脚本原样输出。`Toolchain/driver-host-bus.test.mjs` 打印主机侧发布/可见性/双发布/热插拔/回退/重启的 p50/p95/p99/max，用于 1 ms / 5 ms 数据路径与控制面门禁；`Toolchain/driver-e2e.test.mjs` 在真实产品构建与隔离启动中分别报告默认输入目标 mailbox 可见性、driver 消费延迟（诊断）、控制面热插拔周期和完整 legacy 壳字形 UX 延迟。当前 legacy ZAP 用户态与内核 170/171 服务路径的 guest 处理开销高于 1 ms，因此 1 ms 门禁的验收边界是“宿主输入帧到达真实 Board worker 并写入 DeviceBus 目标 mailbox（可见性）”；完整旧壳字形回显走原有 legacy 输入/控制台兼容路径，单独报告并保留 p99 50 ms / max 1 s 回归上界。最终实测值以合并树测试 stdout 为准，不用估算替代。

## 8. 回归与检查入口

```sh
node Toolchain/driver-host-bus.test.mjs
node Toolchain/driver-package.test.mjs
node Toolchain/obr-driver-kernel.test.mjs
node Toolchain/driver-kernel-audit.test.mjs
node Toolchain/driver-e2e.test.mjs   # 合并树提供
node Toolchain/operation-inventory.mjs --check
node Toolchain/command-inventory.mjs --check
```

`Toolchain/package.json` 的 `test` 脚本已按顺序注册上述五个驱动测试（位于既有测试之后、`npm run nas:test` 之前），并保留旧回归顺序。驱动构建/清单边界断言位于 `Toolchain/driver-package.test.mjs`（`.drvmeta` schema、缓存 key、缓存命中恢复 sidecar、临时目标不落盘/不入索引、遗留 sidecar 清理、`Resource/Bin` 只读）。
