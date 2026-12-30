# 交互内核
`Init/start.obr` 负责上电编排。`Init/handoff.obr` 先发布固件装入完成，等停笔确认后再清屏。
设备初始化后由 `Sys/service.obr` 读取 `/etc/init.conf` 启动服务；默认只声明低权限 `console-login`（`/bin/login`），认证后再由登录程序进入 `/os/sh`。内核不硬编码首个服务或 shell。

在 `Toolchain` 执行 `npm run interactive`，然后单独运行 NAS 服务和 `npm run dev`。
装入的内核是 `kernel/start`。
`/boot/diagnostics` 为一字节二进制 1 时执行额外的 CPU 映像回归、ZXD2 完整自检（含 512 MiB 文件读取）和内核 ABI、进程、映射、基准自检；此时才需要 `/tmp/big512.bin` 与 `/tmp/zxd2-data.txt` 夹具。正常构建与正常启动不生成这两个文件，ZXD2 只做硬件/队列基本初始化。
引导状态写到客机 `/tmp/boot.log`。检查真实界面时必须读画布和命令输出，不能以探针代替。

## 客机服务
`Sys/dispatch.obr` 接收保持位，`Exec/guestsvc.obr` 处理文件和窗口服务。
下表是 `svc` 号，和 `Sys/syscall.mr` 的帧内编号分开。未支持的服务返回 `-38`。

| 服务号 | 行为 |
| --- | --- |
| 2 | 在进程窗口内按位数分配，返回带分配头的载荷地址；优先复用按地址有序的空闲链并切分/合并块，耗尽返回 0。 |
| 3 | 释放服务 2 的堆块；校验块头、边界和重复回收，相邻空闲块合并，成功 0、非法 1。 |
| 4 | 将计数路径转换为文件属性。 |
| 5、6 | 打开和关闭描述符。 |
| 7、8 | 读、写。共享缓冲起点固定，实际字节数写回 +320 位。 |
| 78、79 | 直接读入用户缓冲、从用户缓冲直接写出，不经过固定共享窗。 |
| 14、15 | 修改文件权限和属主，经 nas 同步 NAS 元数据。 |
| 100 | 账户/组数据库、口令校验记录与认证 token 服务。 |
| 101 | 服务/自启管理：读取并持久化 `/etc/init.conf`，按依赖启动、查询状态、启停/重启服务，按配置策略监督重启，要求写操作具备 CAP_SERVICE。 |
| 102 | FS metadata: statx (12-bit mode, stable dev/ino/nlink, security context), xattr/security labels (relabel requires CAP_FS_ETC), path watch events. |
| 16 | 用户帧入口，包括退出、等待、计时、身份、信号和 110 派生。 |
| 17 | 客核请求派生并继承标准流；无调用者时是时钟通知。 |
| 18、19 | 发送信号及读取挂起信号。 |
| 20、21 | 创建管道、等待指定子进程。 |
| 24、25 | dup、dup2。 |
| 28、29、30 | 退出、读取所在目录、读取墙钟毫秒。 |
| 32、33、34 | 身份、任务快照、批量目录项。 |
| 35、36 | 提示符、命令开始事件。 |
| 65 | 取得本进程窗口起点。 |
| 73、74、75、76、77 | 前台控制台格子：查询几何与光标、读行片段、写行片段、定位光标、滚屏。读写每格两个 64 位字（Unicode 标量、属性），按行尾裁剪，+384 返回实际格数。光标操作 0 查询、1/3 定位显示、2 定位隐藏。滚屏操作 0/1 上下滚、2 清屏、3 进入独占备用屏、4 恢复主屏、5 终端所有者设置配色和光标、6 全屏子作业交回屏幕并挂起；退出时自动恢复终端模式与主屏。 |
| 87、89 | 受凭证约束的身份切换、查询父进程号。 |
| 9、34 | 读目录项、批量目录项。 |
| 10、11、31 | 客根 mkdir、unlink、utime，经 nasfd 落到 NAS。 |
| 41、42、43、44、45 | 网卡客核的五个服务号，逻辑在 `nicGuest`。 |
| 46 | 驱动管理旧入口：按调用者路径装入并派生 flat 驱动（`drvSpawnFlat`），返回 pid/core/origin；兼容保留。 |
| 55 | 驱动管理旧入口：按路径重启驱动（`drvRestartDriver`），撤销旧 pid 的 DeviceBus/InputHub 资源后重新派生。 |
| 56 | 驱动管理旧入口：`drvManage` 加载、停止、列出、查询/回滚当前驱动，保留旧 op 1..12 语义。 |
| 57 | 驱动管理旧入口：按驱动路径分槽的 handover 读写/清除（`drvHandover`），并镜像默认槽兼容旧读取。 |
| 88、92、93 | 按 uid/gid 派生、带口令切换身份、查询能否 sudo。 |
| 91 | 读取控制台下一整行。 |
| 156 | 总页数和空闲页写到字节区开头两个字。 |
| 167、168、169 | NAS 空间、syslog 审计文本、打开文件列表。 |
| 170 | DeviceBus v1：通用槽表查询、mailbox 认领/释放/当前绑定与 H2G/G2H 环收发。 |
| 171 | InputHub：按 mailbox claim 接入输入端点，校验并排队 ZKP2/ZPP2 帧，控制旧输入环抑制/回退。 |
| 172 | 前台 TTY 交互回显。+128 用户缓冲位地址、+192 字节数；返回已接收字节数或负错误码。照常排版和回滚，提示符、候选和编辑回显不进入命令输出捕获环。 |
| 173 | 控制终端所属进程建立作业。复用 17 的路径、参数、环境和描述符；+128 组号（0 新建，非零限同会话直接子组），+256 后台标志；+192 返回 pid。首个时间片前完成入组和前台切换。服务 21 等待前台作业停止时向所属壳报告 -4，不收割。 |

终端所属进程还可以用服务 77 操作 5 配置本终端：+192 前景、+256 背景、+320 光标均为 RGB24，+384 光标样式（0 块、1 下划线、2 竖线）。前景或光标和背景相同时拒绝，保留原来的设置。

## 系统调用授权边界
`Sys/syscall.obr` 的 `syscallPolicyClass` / `syscallPolicyError` 是用户 `svc(16)` 进入内核前的统一授权清单，分支内不再散落 PID/euid 判断：
- **公开系统调用**：进程、文件、管道、时钟、信号、只读统计和用户自身资源接口。
- **平台桥接**：`IrqGate(163)`、`BenchGate(130)`、`BenchFull(131)`、`ShellExec(164)` 必须持有 `CAP_PLATFORM_BRIDGE`（bit 39）。`root.default` 携带该位；低权限账户、登录门禁和普通用户 shell 不携带，调用返回 `-13`。
- **硬件窗口**：`IrqGate` 的 `peek/poke` 只接受 IRQ 寄存器页内 `0..4092` 且 4 字节对齐的偏移，门铃只接受 `0..31` 线号；负数、越界、未对齐统一返回 `-22`，不再能通过负偏移访问内核内存。
- **设备收发窗口**：服务 `41..45`（`nicGuest`）的发送/接收缓冲区地址在进入 `niccore` 前由 `procUserAccessOk` 整段约束在调用者窗口内，宿主 `offer`/`carry` 不再接受来自客程序的跨进程或内核裸地址。
- **内核专用**：`IrqWait(160)` 只放行内核主体（`procIsKernel(pid) == 1`）。
- **认证提交**：`AuthCommit(99)` 检查 `CAP_AUTH`，并先验证 flags 缓冲位于调用者窗口内再读取。

新增需要宿主、硬件或内核权限的入口时，必须先登记到该策略并补回归测试。

## 系统调用热路径
- 低编号公开 syscall 直接返回公开策略；`Read`/`Write`/`Open`/`Openat`/`Close`/`Fstat`/`Ioctl` 和常见无 fd 系统调用集中在 fd 表查找附近，冷系统调用后置。
- `userSyscallWithNr` 复用 `dispatchUser` 已读取的调用号，窗口参数只读一次并直接交给 `syscallDispatch`，不再经 `syscallFrameBits` 重读整帧。
- 客机文件/堆/目录服务（2、3、5..9、34、78、79 等）在 `dispatchUser` 与 `guestSvc` 前置，避免每次读写成串比较无关服务号。
- `obr::sys::home` / `obr::proc::home` 缓存窗口起点；用户帧只写 ABI 使用的字段，不再每次清空 256 B TrapFrame。旧信号分发仅在安装过用户 handler 时轮询 `sigpending`，空待处理掩码直接跳过位扫描。

## 终端和作业
启动后在壳的读行处按 F12 切到下一个正在运行或已启用的控制台，跳过未配置的槽位。只配置一个控制台时保持原位。110 的第六个参数为 0 时普通派生，为 1 时仅当前终端壳可以请求 `/os/sh` 换台；新槽位实际启动的程序和身份由 `/etc/init.conf` 决定。新进程有自己的内存和文件表；切回时从原调用返回。控制台数见 `Fs/console.mr`。

前台控制台的描述符读取和整行读取都会在取字节前验证进程组。后台作业尝试读控制台时收到 SIGTTIN，保留原读请求；`fg` 移交前台后继续等待输入。信号被阻塞或忽略时返回 I/O 错误。Vim 主动挂起会先交回备用屏，继续运行时重新申请并重画。控制台格子头的第 11、12、13 个字（从零起）分别发布前台组号、会话所属进程和备用屏所属进程，供验收回读。

`Sched/park.obr` 保存读写、等待子进程和定时等待的回复位置。空管道有写端时等数据，写端全关才返回 EOF。STOP/TSTP 保留等待原因，CONT 后按原等待条件继续；`fg` 要等待真正退出。以 root 执行 `sudo` 不能证明普通用户获得过授权。

## 阻塞读写契约
- 服务 7、8、78、79 与 `SyscallNo::Read`/`Write` 在数据暂不可用或写侧暂满时，把 `-11` 留在内核的 `dispatch`/`park` 等待层挂起并重试；客程序只会收到成功（实际个数在帧槽）或真实错误，读回 0 字节表示 EOF。旧的正数 `14` 不再是客程序契约。
- `parkGuestIo`/`parkGuestWriting` 统一判定阻塞读写服务与方向；`fdWaitQueue` 为 pipe、PTY 读和控制台读提供等待队列，`parkRead`/`parkSyncStart` 挂起，`parkResolve`/`parkPump`/`dispatchSyncPoll` 在仍返回 `-11` 时继续等待，不把 `-11` 交回用户。
- 命令只在写侧按实际字节数续写短写；不得为阻塞 I/O 手写 `yield`/重试循环。`obr::yield::once()` 只留给长计算或退避等主动让出场景。
- 同步 `Write` 与客机服务 7、8、79 共用 `Sys/syscall.obr` 的 `syscallPtySignal`，在 PTY 主端写入后把行规程信号投递给前台进程组；`Exec/guestsvc.obr` 不再绕过这条路径。`Toolchain/fixtures/pty-signal-native.obr` 与 `node Toolchain/termio-native.test.mjs` 覆盖两条原生调用路径，真实客机的 `node Toolchain/process-enumeration.test.mjs` 以 `PROCESS_ASYNC_SIGNAL_OK` 验证服务 79 写入产生的异步信号。

## 服务与自启管理
`/etc/init.conf` 是自启服务的唯一配置源，按节声明 `exec`、可重复的 `arg`、`user`/`group`、`console`（1 起始的控制台槽）、`restart`（`never`/`on-failure`/`always`）、`after` 与 `enabled`。
`Sys/service.obr` 在 `start.obr` 中通过 `serviceInit()` 按 `after` 顺序拉起启用服务；非控制台服务在独立用户核心运行并继承 `/dev/null` 标准流，控制台服务由通用 `Proc/terminals.obr` 装入并强制配置的 uid/gid 与文件能力，登录门禁仍以 65534 与 `CAP_AUTH` 运行。
进程退出时 `proc.obr` 把退出码交给监督器，`dispatch.obr` 每轮调用 `servicePump()` 按策略和退避时间重新拉起；`/bin/service` 通过服务 101 提供 `list`、`status`、`start`、`stop`、`restart`、`enable`、`disable`、`reload`，写操作审计为 `service`。
