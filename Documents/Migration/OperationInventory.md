# 旧操作/系统调用/启动故障路径/库/设备/命令选项归档

> 规范性迁移归档（机器源：[OperationInventory.json](./OperationInventory.json)，schema `zeros.migration.operation-inventory/1`）。

每个旧条目必须落入 `new-operation` / `guest-combination` / `explicit-cancel`（带 `productSignoff`）。缺能力必须先补协议正文、Registry/Index、schema 与反例再开发，禁止复活旧协议或猜测旧编号。登记表 consumers 只是接点，不等于运行时实现；`buildTargets` 守卫禁止旧协议 ID 与 legacy userland 副本进入构建。

## 摘要

| 类别 | 数量 |
| --- | ---: |
| withdrawn protocols | 21 |
| new registered operations | 248 |
| legacy SyscallNo entries | 92 |
| legacy kernel services | 63 |
| legacy unimplemented service call sites | 17 |
| boot/fault paths | 12 |
| active library/driver files | 569 |
| legacy userland copies | 62 |
| platform devices | 1 |
| protocol endpoints | 20 |
| commands | 199 |
| command option literals | 1528 |
| build targets | 227 |
| build source files | 387 |

处置分布：new-operation=109，guest-combination=908，explicit-cancel=39；missingCapabilities=0。

## 已撤销旧协议（explicit-cancel + productSignoff）

| 旧标识 | 后继新协议 | withdrawnIn | reason | signoff record |
| --- | --- | --- | --- | --- |
| `ZBAR1` | ZBAR2 | 2026-12-13 | 字节寻址与批量执行断代 | `Documents/Protocol/protocols.json#tombstones/ZBAR1` |
| `ZCLK1` | ZCLK2 | 2026-12-13 | 字节寻址与批量执行断代 | `Documents/Protocol/protocols.json#tombstones/ZCLK1` |
| `ZCP1` | ZCP3 | 2026-12-13 | 字节寻址与批量执行断代 | `Documents/Protocol/protocols.json#tombstones/ZCP1` |
| `ZCP2` | ZCP3 | 2026-12-13 | 字节寻址与批量执行断代 | `Documents/Protocol/protocols.json#tombstones/ZCP2` |
| `ZDMA1` | ZDMA2 | 2026-12-13 | 字节寻址与批量执行断代 | `Documents/Protocol/protocols.json#tombstones/ZDMA1` |
| `ZDP1` | ZDP2 | 2026-12-13 | 字节寻址与批量执行断代 | `Documents/Protocol/protocols.json#tombstones/ZDP1` |
| `ZGP1` | ZGP2 | 2026-12-13 | 字节寻址与批量执行断代 | `Documents/Protocol/protocols.json#tombstones/ZGP1` |
| `ZIOMMU1` | ZIOMMU2 | 2026-12-13 | 字节寻址与批量执行断代 | `Documents/Protocol/protocols.json#tombstones/ZIOMMU1` |
| `ZIRQ1` | ZIRQ2 | 2026-12-13 | 字节寻址与批量执行断代 | `Documents/Protocol/protocols.json#tombstones/ZIRQ1` |
| `ZKABI1` | ZKABI2 | 2026-12-13 | 字节寻址与批量执行断代 | `Documents/Protocol/protocols.json#tombstones/ZKABI1` |
| `ZKP1` | ZKP2 | 2026-12-13 | 字节寻址与批量执行断代 | `Documents/Protocol/protocols.json#tombstones/ZKP1` |
| `ZMP1` | ZMP2 | 2026-12-13 | 字节寻址与批量执行断代 | `Documents/Protocol/protocols.json#tombstones/ZMP1` |
| `ZNC1` | ZNC2 | 2026-12-13 | 字节寻址与批量执行断代 | `Documents/Protocol/protocols.json#tombstones/ZNC1` |
| `ZNP1` | ZNP2 | 2026-12-13 | 字节寻址与批量执行断代 | `Documents/Protocol/protocols.json#tombstones/ZNP1` |
| `ZPMM1` | ZPMM2 | 2026-12-13 | 字节寻址与批量执行断代 | `Documents/Protocol/protocols.json#tombstones/ZPMM1` |
| `ZPP1` | ZPP2 | 2026-12-13 | 字节寻址与批量执行断代 | `Documents/Protocol/protocols.json#tombstones/ZPP1` |
| `ZRNG1` | ZRNG2 | 2026-12-13 | 字节寻址与批量执行断代 | `Documents/Protocol/protocols.json#tombstones/ZRNG1` |
| `ZSP1` | ZSP2 | 2026-12-13 | 字节寻址与批量执行断代 | `Documents/Protocol/protocols.json#tombstones/ZSP1` |
| `ZVHP1` | ZVHP2 | 2026-12-13 | 字节寻址与批量执行断代 | `Documents/Protocol/protocols.json#tombstones/ZVHP1` |
| `ZXD1` | ZXD2 | 2026-12-13 | 字节寻址与批量执行断代 | `Documents/Protocol/protocols.json#tombstones/ZXD1` |
| `ZXP1` | ZXP2 | 2026-12-13 | 字节寻址与批量执行断代 | `Documents/Protocol/protocols.json#tombstones/ZXP1` |

## 新协议操作（new-operation）

| 分类 | 数量 |
| --- | ---: |
| cpu-instruction | 56 |
| device-operation | 108 |
| draw-compute | 10 |
| status | 18 |
| system-call | 56 |

## 旧系统调用枚举（SyscallNo）与处置

| 旧名 | 编号 | 处置 | 新操作/组合基元 |
| --- | ---: | --- | --- |
| `Null` | 0 | explicit-cancel | signoff:Documents/Protocol/PhysicalHardware/Cpu/ZKABI2.md §3 |
| `Exit` | 1 | new-operation | `ZKABI2.KABIOperation.exit` |
| `ExitGroup` | 2 | new-operation | `ZKABI2.KABIOperation.exit` |
| `GetPid` | 3 | new-operation | `ZKABI2.KABIOperation.identity` |
| `GetPpid` | 4 | new-operation | `ZKABI2.KABIOperation.identity` |
| `GetTid` | 5 | new-operation | `ZKABI2.KABIOperation.identity` |
| `Open` | 6 | new-operation | `ZKABI2.KABIOperation.open` |
| `Openat` | 7 | new-operation | `ZKABI2.KABIOperation.open` |
| `Close` | 8 | new-operation | `ZKABI2.KABIOperation.close` |
| `Read` | 9 | new-operation | `ZKABI2.KABIOperation.read` |
| `Write` | 10 | new-operation | `ZKABI2.KABIOperation.write` |
| `Lseek` | 13 | new-operation | `ZKABI2.KABIOperation.seek` |
| `Dup` | 14 | new-operation | `ZKABI2.KABIOperation.dup` |
| `Dup2` | 15 | new-operation | `ZKABI2.KABIOperation.dup` |
| `Dup3` | 16 | new-operation | `ZKABI2.KABIOperation.dup` |
| `Pipe` | 18 | new-operation | `ZKABI2.KABIOperation.pipe` |
| `Fstat` | 23 | new-operation | `ZKABI2.KABIOperation.statfd` |
| `Mmap` | 27 | new-operation | `ZKABI2.KABIOperation.map` |
| `Munmap` | 28 | new-operation | `ZKABI2.KABIOperation.unmap` |
| `Mprotect` | 29 | new-operation | `ZKABI2.KABIOperation.protect` |
| `Brk` | 30 | guest-combination | `ZKABI2.KABIOperation.map`, `ZKABI2.KABIOperation.unmap`, `ZKABI2.KABIOperation.usage` |
| `Fork` | 33 | new-operation | `ZKABI2.KABIOperation.fork` |
| `Clone` | 34 | new-operation | `ZKABI2.KABIOperation.thread` |
| `Execve` | 35 | new-operation | `ZKABI2.KABIOperation.exec` |
| `Wait4` | 36 | new-operation | `ZKABI2.KABIOperation.wait` |
| `Getuid` | 53 | new-operation | `ZKABI2.KABIOperation.identity` |
| `Geteuid` | 54 | new-operation | `ZKABI2.KABIOperation.identity` |
| `Getgid` | 55 | new-operation | `ZKABI2.KABIOperation.identity` |
| `Getegid` | 56 | new-operation | `ZKABI2.KABIOperation.identity` |
| `Stat` | 67 | new-operation | `ZKABI2.KABIOperation.stat` |
| `Lstat` | 68 | new-operation | `ZKABI2.KABIOperation.stat` |
| `Access` | 69 | guest-combination | `ZKABI2.KABIOperation.stat`, `ZKABI2.KABIOperation.identity` |
| `Chmod` | 70 | new-operation | `ZKABI2.KABIOperation.setmeta` |
| `Fchmod` | 71 | guest-combination | `ZKABI2.KABIOperation.statfd`, `ZKABI2.KABIOperation.setmeta` |
| `Chown` | 72 | new-operation | `ZKABI2.KABIOperation.setmeta` |
| `Fchown` | 73 | guest-combination | `ZKABI2.KABIOperation.statfd`, `ZKABI2.KABIOperation.setmeta` |
| `Mkdir` | 74 | new-operation | `ZKABI2.KABIOperation.mkdir` |
| `Rmdir` | 76 | new-operation | `ZKABI2.KABIOperation.remove` |
| `Unlink` | 77 | new-operation | `ZKABI2.KABIOperation.remove` |
| `Rename` | 78 | new-operation | `ZKABI2.KABIOperation.rename` |
| `Chdir` | 83 | new-operation | `ZKABI2.KABIOperation.chdir` |
| `Getcwd` | 82 | new-operation | `ZKABI2.KABIOperation.cwd` |
| `Umask` | 85 | new-operation | `ZKABI2.KABIOperation.umask` |
| `Getrusage` | 88 | new-operation | `ZKABI2.KABIOperation.usage` |
| `Getrlimit` | 89 | new-operation | `ZKABI2.KABIOperation.limits` |
| `Setrlimit` | 90 | guest-combination | `ZKABI2.KABIOperation.limits`, `ZKABI2.KABIOperation.budget` |
| `ClockGettime` | 91 | new-operation | `ZKABI2.KABIOperation.clock` |
| `Nanosleep` | 92 | new-operation | `ZKABI2.KABIOperation.sleep` |
| `ClockNanosleep` | 93 | new-operation | `ZKABI2.KABIOperation.sleep` |
| `Times` | 94 | new-operation | `ZKABI2.KABIOperation.usage` |
| `Sysconf` | 95 | new-operation | `ZKABI2.KABIOperation.budget` |
| `Yield` | 97 | guest-combination | `ZKABI2.KABIOperation.sleep`, `ZKABI2.KABIOperation.waitword` |
| `Getdents` | 100 | new-operation | `ZKABI2.KABIOperation.list` |
| `Setuid` | 105 | guest-combination | `ZKABI2.KABIOperation.identity`, `ZKABI2.KABIOperation.audit` |
| `Setgid` | 106 | guest-combination | `ZKABI2.KABIOperation.identity`, `ZKABI2.KABIOperation.audit` |
| `Spawn` | 110 | new-operation | `ZKABI2.KABIOperation.spawn` |
| `AuthMint` | 98 | guest-combination | `ZKABI2.KABIOperation.identity`, `ZKABI2.KABIOperation.audit` |
| `AuthCommit` | 99 | guest-combination | `ZKABI2.KABIOperation.identity`, `ZKABI2.KABIOperation.audit` |
| `Ioctl` | 111 | guest-combination | `ZKABI2.KABIOperation.terminal`, `ZKABI2.KABIOperation.setterminal` |
| `Getrandom` | 112 | new-operation | `ZKABI2.KABIOperation.random` |
| `Kill` | 62 | new-operation | `ZKABI2.KABIOperation.signal` |
| `Sigprocmask` | 114 | guest-combination | `ZKABI2.KABIOperation.signal`, `ZKABI2.KABIOperation.waitword` |
| `AuditRead` | 120 | new-operation | `ZKABI2.KABIOperation.audit` |
| `AuditCount` | 121 | new-operation | `ZKABI2.KABIOperation.audit` |
| `BenchGate` | 130 | guest-combination | `ZKABI2.KABIOperation.map`, `ZKABI2.KABIOperation.read`, `ZKABI2.KABIOperation.write`, `ZKABI2.KABIOperation.sleep`, `ZKABI2.KABIOperation.usage` |
| `BenchFull` | 131 | guest-combination | `ZKABI2.KABIOperation.map`, `ZKABI2.KABIOperation.read`, `ZKABI2.KABIOperation.write`, `ZKABI2.KABIOperation.sleep`, `ZKABI2.KABIOperation.usage` |
| `Sigaction` | 137 | guest-combination | `ZKABI2.KABIOperation.signal`, `ZKABI2.KABIOperation.waitword` |
| `Sigpending` | 138 | guest-combination | `ZKABI2.KABIOperation.signal` |
| `Sigclear` | 139 | guest-combination | `ZKABI2.KABIOperation.signal` |
| `Setpgid` | 140 | new-operation | `ZKABI2.KABIOperation.group` |
| `Getpgid` | 141 | new-operation | `ZKABI2.KABIOperation.group` |
| `Setsid` | 142 | new-operation | `ZKABI2.KABIOperation.session` |
| `Getsid` | 143 | new-operation | `ZKABI2.KABIOperation.session` |
| `Tcsetpgrp` | 144 | guest-combination | `ZKABI2.KABIOperation.setterminal`, `ZKABI2.KABIOperation.group` |
| `Tcgetpgrp` | 145 | new-operation | `ZKABI2.KABIOperation.terminal` |
| `SessionCount` | 150 | guest-combination | `ZKABI2.KABIOperation.session`, `ZKABI2.KABIOperation.enumerate` |
| `SessionRead` | 151 | guest-combination | `ZKABI2.KABIOperation.session`, `ZKABI2.KABIOperation.enumerate` |
| `WtmpCount` | 152 | guest-combination | `ZKABI2.KABIOperation.audit`, `ZKABI2.KABIOperation.enumerate` |
| `WtmpRead` | 153 | guest-combination | `ZKABI2.KABIOperation.audit`, `ZKABI2.KABIOperation.enumerate` |
| `ProcCount` | 154 | new-operation | `ZKABI2.KABIOperation.enumerate` |
| `ProcRead` | 155 | new-operation | `ZKABI2.KABIOperation.enumerate` |
| `MemInfo` | 156 | guest-combination | `ZKABI2.KABIOperation.budget`, `ZPMM2.PMMOperation.usage` |
| `VfsInfo` | 157 | guest-combination | `ZKABI2.KABIOperation.stat`, `ZKABI2.KABIOperation.syncdir` |
| `TtyName` | 159 | guest-combination | `ZKABI2.KABIOperation.terminal`, `ZKABI2.KABIOperation.pty` |
| `IrqWait` | 160 | guest-combination | `ZIRQ2.IRQOperation.claim`, `ZIRQ2.IRQOperation.eoi`, `ZKABI2.KABIOperation.sleep` |
| `SchedSetaffinity` | 161 | guest-combination | `ZCP3.CPOperation.save`, `ZCP3.CPOperation.resume` |
| `SchedGetaffinity` | 162 | guest-combination | `ZCP3.CPOperation.save`, `ZCP3.CPOperation.resume` |
| `IrqGate` | 163 | guest-combination | `ZBAR2.BAROperation.read`, `ZBAR2.BAROperation.write`, `ZIRQ2.IRQOperation.claim` |
| `ShellExec` | 164 | guest-combination | `ZKABI2.KABIOperation.spawn`, `ZKABI2.KABIOperation.exec`, `ZKABI2.KABIOperation.open`, `ZKABI2.KABIOperation.read`, `ZKABI2.KABIOperation.write` |
| `ThreadExit` | 165 | new-operation | `ZKABI2.KABIOperation.finish` |
| `SchedSetweight` | 166 | guest-combination | `ZCP3.CPOperation.save`, `ZCP3.CPOperation.resume` |
| `SchedGetweight` | 167 | guest-combination | `ZCP3.CPOperation.save`, `ZCP3.CPOperation.resume` |

## 旧内核服务号与处置

| 服务号 | 处置 | 新操作/组合基元 | 说明 |
| ---: | --- | --- | --- |
| 2 | guest-combination | `ZKABI2.KABIOperation.map`, `ZKABI2.KABIOperation.unmap` | 在进程窗口内按位数分配，返回带分配头的载荷地址；优先复用按地址有序的空闲链并切分/合并块，耗尽返回 0。 |
| 3 | guest-combination | `ZKABI2.KABIOperation.unmap` | 释放服务 2 的堆块；校验块头、边界和重复回收，相邻空闲块合并，成功 0、非法 1。 |
| 4 | new-operation | `ZKABI2.KABIOperation.stat` | 将计数路径转换为文件属性。 |
| 5 | new-operation | `ZKABI2.KABIOperation.open` | 打开和关闭描述符。 |
| 6 | new-operation | `ZKABI2.KABIOperation.close` | 打开和关闭描述符。 |
| 7 | new-operation | `ZKABI2.KABIOperation.read` | 读、写。共享缓冲起点固定，实际字节数写回 +320 位。 |
| 8 | new-operation | `ZKABI2.KABIOperation.write` | 读、写。共享缓冲起点固定，实际字节数写回 +320 位。 |
| 9 | new-operation | `ZKABI2.KABIOperation.list` | 读目录项、批量目录项。 |
| 10 | new-operation | `ZKABI2.KABIOperation.mkdir` | 客根 mkdir、unlink、utime，经 nasfd 落到 NAS。 |
| 11 | new-operation | `ZKABI2.KABIOperation.remove` | 客根 mkdir、unlink、utime，经 nasfd 落到 NAS。 |
| 14 | new-operation | `ZKABI2.KABIOperation.setmeta` | 修改文件权限和属主，经 nas 同步 NAS 元数据。 |
| 15 | new-operation | `ZKABI2.KABIOperation.setmeta` | 修改文件权限和属主，经 nas 同步 NAS 元数据。 |
| 16 | guest-combination | `ZKABI2.KABIOperation.exit`, `ZKABI2.KABIOperation.wait`, `ZKABI2.KABIOperation.clock`, `ZKABI2.KABIOperation.identity`, `ZKABI2.KABIOperation.signal`, `ZKABI2.KABIOperation.spawn` | 用户帧入口，包括退出、等待、计时、身份、信号和 110 派生。 |
| 17 | new-operation | `ZKABI2.KABIOperation.spawn` | 客核请求派生并继承标准流；无调用者时是时钟通知。 |
| 18 | new-operation | `ZKABI2.KABIOperation.signal` | 发送信号及读取挂起信号。 |
| 19 | guest-combination | `ZKABI2.KABIOperation.signal` | 发送信号及读取挂起信号。 |
| 20 | new-operation | `ZKABI2.KABIOperation.pipe` | 创建管道、等待指定子进程。 |
| 21 | new-operation | `ZKABI2.KABIOperation.wait` | 创建管道、等待指定子进程。 |
| 24 | new-operation | `ZKABI2.KABIOperation.dup` | dup、dup2。 |
| 25 | new-operation | `ZKABI2.KABIOperation.dup` | dup、dup2。 |
| 28 | new-operation | `ZKABI2.KABIOperation.exit` | 退出、读取所在目录、读取墙钟毫秒。 |
| 29 | new-operation | `ZKABI2.KABIOperation.cwd` | 退出、读取所在目录、读取墙钟毫秒。 |
| 30 | new-operation | `ZKABI2.KABIOperation.clock` | 退出、读取所在目录、读取墙钟毫秒。 |
| 31 | new-operation | `ZKABI2.KABIOperation.setmeta` | 客根 mkdir、unlink、utime，经 nasfd 落到 NAS。 |
| 32 | new-operation | `ZKABI2.KABIOperation.identity` | 身份、任务快照、批量目录项。 |
| 33 | new-operation | `ZKABI2.KABIOperation.enumerate` | 身份、任务快照、批量目录项。 |
| 34 | new-operation | `ZKABI2.KABIOperation.list` | 身份、任务快照、批量目录项。；读目录项、批量目录项。 |
| 35 | guest-combination | `ZKABI2.KABIOperation.terminal`, `ZKABI2.KABIOperation.audit` | 提示符、命令开始事件。 |
| 36 | guest-combination | `ZKABI2.KABIOperation.audit`, `ZKABI2.KABIOperation.terminal` | 提示符、命令开始事件。 |
| 41 | guest-combination | `ZNC2.NCOperation.link` | 网卡客核的五个服务号，逻辑在 `nicGuest`。 |
| 42 | guest-combination | `ZNC2.NCOperation.tx` | 网卡客核的五个服务号，逻辑在 `nicGuest`。 |
| 43 | guest-combination | `ZNC2.NCOperation.rx` | 网卡客核的五个服务号，逻辑在 `nicGuest`。 |
| 44 | guest-combination | `ZNC2.NCOperation.stats` | 网卡客核的五个服务号，逻辑在 `nicGuest`。 |
| 45 | guest-combination | `ZNC2.NCOperation.txQueue` | 网卡客核的五个服务号，逻辑在 `nicGuest`。 |
| 46 | guest-combination | `ZKABI2.KABIOperation.spawn`, `ZKABI2.KABIOperation.bindlib`, `ZKABI2.KABIOperation.device` | 驱动管理旧入口：按调用者路径装入并派生 flat 驱动（`drvSpawnFlat`），返回 pid/core/origin；兼容保留。 |
| 55 | guest-combination | `ZKABI2.KABIOperation.signal`, `ZKABI2.KABIOperation.spawn`, `ZVHP2.VHPOperation.revoke` | 驱动管理旧入口：按路径重启驱动（`drvRestartDriver`），撤销旧 pid 的 DeviceBus/InputHub 资源后重新派生。 |
| 56 | guest-combination | `ZKABI2.KABIOperation.spawn`, `ZKABI2.KABIOperation.signal`, `ZKABI2.KABIOperation.enumerate`, `ZVHP2.VHPOperation.enumerate` | 驱动管理旧入口：`drvManage` 加载、停止、列出、查询/回滚当前驱动，保留旧 op 1..12 语义。 |
| 57 | guest-combination | `ZKABI2.KABIOperation.device`, `ZKABI2.KABIOperation.spawn` | 驱动管理旧入口：按驱动路径分槽的 handover 读写/清除（`drvHandover`），并镜像默认槽兼容旧读取。 |
| 65 | guest-combination | `ZKABI2.KABIOperation.limits`, `ZKABI2.KABIOperation.map` | 取得本进程窗口起点。 |
| 73 | guest-combination | `ZKABI2.KABIOperation.terminal` | 前台控制台格子：查询几何与光标、读行片段、写行片段、定位光标、滚屏。读写每格两个 64 位字（Unicode 标量、属性），按行尾裁剪，+384 返回实际格数。光标操作 0 查询、1/3 定位显示、2 定位隐藏。滚屏操作 0/1 上下滚、2 清屏、3 进入独占备用屏、4 恢复主屏、5 终端所有者设置配色和光标、6 全屏子作业交回屏幕并挂起；退出时自动恢复终端模式与主屏。 |
| 74 | guest-combination | `ZKABI2.KABIOperation.terminal` | 前台控制台格子：查询几何与光标、读行片段、写行片段、定位光标、滚屏。读写每格两个 64 位字（Unicode 标量、属性），按行尾裁剪，+384 返回实际格数。光标操作 0 查询、1/3 定位显示、2 定位隐藏。滚屏操作 0/1 上下滚、2 清屏、3 进入独占备用屏、4 恢复主屏、5 终端所有者设置配色和光标、6 全屏子作业交回屏幕并挂起；退出时自动恢复终端模式与主屏。 |
| 75 | guest-combination | `ZKABI2.KABIOperation.terminal` | 前台控制台格子：查询几何与光标、读行片段、写行片段、定位光标、滚屏。读写每格两个 64 位字（Unicode 标量、属性），按行尾裁剪，+384 返回实际格数。光标操作 0 查询、1/3 定位显示、2 定位隐藏。滚屏操作 0/1 上下滚、2 清屏、3 进入独占备用屏、4 恢复主屏、5 终端所有者设置配色和光标、6 全屏子作业交回屏幕并挂起；退出时自动恢复终端模式与主屏。 |
| 76 | guest-combination | `ZKABI2.KABIOperation.terminal` | 前台控制台格子：查询几何与光标、读行片段、写行片段、定位光标、滚屏。读写每格两个 64 位字（Unicode 标量、属性），按行尾裁剪，+384 返回实际格数。光标操作 0 查询、1/3 定位显示、2 定位隐藏。滚屏操作 0/1 上下滚、2 清屏、3 进入独占备用屏、4 恢复主屏、5 终端所有者设置配色和光标、6 全屏子作业交回屏幕并挂起；退出时自动恢复终端模式与主屏。 |
| 77 | guest-combination | `ZKABI2.KABIOperation.terminal` | 前台控制台格子：查询几何与光标、读行片段、写行片段、定位光标、滚屏。读写每格两个 64 位字（Unicode 标量、属性），按行尾裁剪，+384 返回实际格数。光标操作 0 查询、1/3 定位显示、2 定位隐藏。滚屏操作 0/1 上下滚、2 清屏、3 进入独占备用屏、4 恢复主屏、5 终端所有者设置配色和光标、6 全屏子作业交回屏幕并挂起；退出时自动恢复终端模式与主屏。 |
| 78 | new-operation | `ZKABI2.KABIOperation.read` | 直接读入用户缓冲、从用户缓冲直接写出，不经过固定共享窗。 |
| 79 | new-operation | `ZKABI2.KABIOperation.write` | 直接读入用户缓冲、从用户缓冲直接写出，不经过固定共享窗。 |
| 87 | guest-combination | `ZKABI2.KABIOperation.identity`, `ZKABI2.KABIOperation.audit` | 受凭证约束的身份切换、查询父进程号。 |
| 88 | guest-combination | `ZKABI2.KABIOperation.spawn`, `ZKABI2.KABIOperation.identity`, `ZKABI2.KABIOperation.audit` | 按 uid/gid 派生、带口令切换身份、查询能否 sudo。 |
| 89 | new-operation | `ZKABI2.KABIOperation.identity` | 受凭证约束的身份切换、查询父进程号。 |
| 91 | guest-combination | `ZKABI2.KABIOperation.read`, `ZKABI2.KABIOperation.terminal` | 读取控制台下一整行。 |
| 92 | guest-combination | `ZKABI2.KABIOperation.identity`, `ZKABI2.KABIOperation.audit` | 按 uid/gid 派生、带口令切换身份、查询能否 sudo。 |
| 93 | guest-combination | `ZKABI2.KABIOperation.identity`, `ZKABI2.KABIOperation.audit` | 按 uid/gid 派生、带口令切换身份、查询能否 sudo。 |
| 100 | guest-combination | `ZKABI2.KABIOperation.identity`, `ZKABI2.KABIOperation.audit` | 账户/组数据库、口令校验记录与认证 token 服务。 |
| 101 | guest-combination | `ZKABI2.KABIOperation.identity`, `ZKABI2.KABIOperation.audit` | 服务/自启管理：读取并持久化 `/etc/init.conf`，按依赖启动、查询状态、启停/重启服务，按配置策略监督重启，要求写操作具备 CAP_SERVICE。 |
| 102 | new-operation | `ZNP2.NPOperation.statx`, `ZNP2.NPOperation.getxattr`, `ZNP2.NPOperation.setxattr`, `ZNP2.NPOperation.listxattr`, `ZNP2.NPOperation.removexattr` | FS metadata: statx (12-bit mode, stable dev/ino/nlink, security context), xattr/security labels (relabel requires CAP_FS_ETC), path watch events. |
| 156 | guest-combination | `ZKABI2.KABIOperation.budget`, `ZPMM2.PMMOperation.usage` | 总页数和空闲页写到字节区开头两个字。 |
| 167 | guest-combination | `ZKABI2.KABIOperation.stat`, `ZKABI2.KABIOperation.budget` | NAS 空间、syslog 审计文本、打开文件列表。 |
| 168 | new-operation | `ZKABI2.KABIOperation.audit` | NAS 空间、syslog 审计文本、打开文件列表。 |
| 169 | guest-combination | `ZKABI2.KABIOperation.enumerate`, `ZKABI2.KABIOperation.statfd` | NAS 空间、syslog 审计文本、打开文件列表。 |
| 170 | guest-combination | `ZVHP2.VHPOperation.enumerate`, `ZVHP2.VHPOperation.describe`, `ZVHP2.VHPOperation.bind`, `ZVHP2.VHPOperation.revoke`, `ZXD2.XDOperation.poll`, `ZXD2.XDOperation.wait` | DeviceBus v1：通用槽表查询、mailbox 认领/释放/当前绑定与 H2G/G2H 环收发。 |
| 171 | guest-combination | `ZKP2.KPOperation.read`, `ZKP2.KPOperation.snapshot`, `ZPP2.PPOperation.read`, `ZPP2.PPOperation.snapshot` | InputHub：按 mailbox claim 接入输入端点，校验并排队 ZKP2/ZPP2 帧，控制旧输入环抑制/回退。 |
| 172 | guest-combination | `ZKABI2.KABIOperation.terminal` | 前台 TTY 交互回显。+128 用户缓冲位地址、+192 字节数；返回已接收字节数或负错误码。照常排版和回滚，提示符、候选和编辑回显不进入命令输出捕获环。 |
| 173 | guest-combination | `ZKABI2.KABIOperation.spawn`, `ZKABI2.KABIOperation.terminal`, `ZKABI2.KABIOperation.signal` | 控制终端所属进程建立作业。复用 17 的路径、参数、环境和描述符；+128 组号（0 新建，非零限同会话直接子组），+256 后台标志；+192 返回 pid。首个时间片前完成入组和前台切换。服务 21 等待前台作业停止时向所属壳报告 -4，不收割。 |

## 引导/故障路径

| 路径 | 类别 | 处置 | 组合基元 | 源文件 |
| --- | --- | --- | --- | --- |
| `boot.firmware.platform` | boot | guest-combination | `ZVHP2.VHPOperation.start`, `ZGP2.GPOperation.buffer`, `ZGP2.Draw.glyphs`, `ZDP2.DPOperation.present` | `ZerOS-PRO/Boot/Bios.obr`<br>`ZerOS-PRO/Boot/Clear.obr`<br>`ZerOS-PRO/Boot/Logo.obr`<br>`ZerOS-PRO/Boot/Panel.obr`<br>`ZerOS-PRO/Boot/Splash.obr`<br>`ZerOS-PRO/Boot/Keys.obr`<br>`ZerOS-PRO/Boot/SetupPanel.obr` |
| `boot.loader.image` | boot | guest-combination | `ZKABI2.KABIOperation.open`, `ZKABI2.KABIOperation.read`, `ZKABI2.KABIOperation.write`, `ZKABI2.KABIOperation.bindlib`, `ZKABI2.KABIOperation.symbol`, `ZKABI2.KABIOperation.spawn`, `ZKABI2.KABIOperation.exec` | `ZerOS-PRO/Boot/Load.obr`<br>`ZerOS-PRO/Kernel/Exec/loader.obr`<br>`ZerOS-PRO/Kernel/Exec/dynbind.obr`<br>`ZerOS-PRO/Kernel/Exec/spawn.obr` |
| `boot.kernel.init` | boot | guest-combination | `ZKABI2.KABIOperation.identity`, `ZKABI2.KABIOperation.clock`, `ZKABI2.KABIOperation.open`, `ZKABI2.KABIOperation.read`, `ZKABI2.KABIOperation.write`, `ZKABI2.KABIOperation.spawn` | `ZerOS-PRO/Kernel/Init/start.obr`<br>`ZerOS-PRO/Kernel/Init/handoff.obr`<br>`ZerOS-PRO/Kernel/Init/bootlog.obr`<br>`ZerOS-PRO/Kernel/Init/readiness.obr`<br>`ZerOS-PRO/Kernel/Init/readiness.mr`<br>`ZerOS-PRO/Kernel/Init/errscreen.obr`<br>`ZerOS-PRO/Kernel/Init/errscreen.mr` |
| `boot.ap.entry` | boot | new-operation | `ZCP3.CPOperation.create`, `ZCP3.CPOperation.restore`, `ZCP3.CPOperation.resume`, `ZVHP2.VHPOperation.start` | `ZerOS-PRO/Hardware/Machine/ApBoot.generated.ts`<br>`ZerOS-PRO/Hardware/Machine/MachineLayout.generated.ts`<br>`ZerOS-PRO/Hardware/Machine/BringupSpec.json` |
| `boot.handoff.display` | boot | guest-combination | `ZDP2.DPOperation.present`, `ZDP2.DPOperation.feedback`, `ZKABI2.KABIOperation.write` | `ZerOS-PRO/Kernel/Init/handoff.obr`<br>`ZerOS-PRO/Kernel/Sys/syscall.mr` |
| `fault.trap.frame` | fault | guest-combination | `ZCP3.Instruction.trapset`, `ZCP3.Instruction.trapret`, `ZCP3.CPOperation.stop`, `ZIRQ2.IRQOperation.claim` | `ZerOS-PRO/Kernel/Arch/trap.obr`<br>`ZerOS-PRO/Hardware/Cpu/Enum/FaultCode.ts`<br>`ZerOS-PRO/Hardware/Cpu/Enum/FaultSource.ts` |
| `fault.crashlog` | fault | guest-combination | `ZKABI2.KABIOperation.audit`, `ZKABI2.KABIOperation.write`, `ZNP2.NPOperation.write` | `ZerOS-PRO/Kernel/Sys/crashlog.obr`<br>`ZerOS-PRO/Kernel/Sys/audit.obr` |
| `fault.syscall.error` | fault | guest-combination | `ZKABI2.KABIOperation.identity`, `ZKABI2.KABIOperation.limits`, `ZXD2.Status.INVALID`, `ZXD2.Status.UNSUPPORTED`, `ZXD2.Status.DENIED` | `ZerOS-PRO/Kernel/Sys/syscall.mr`<br>`ZerOS-PRO/Kernel/Sys/syscall.obr`<br>`ZerOS-PRO/Kernel/Sys/dispatch.obr` |
| `fault.process.exit` | fault | guest-combination | `ZKABI2.KABIOperation.exit`, `ZKABI2.KABIOperation.wait`, `ZKABI2.KABIOperation.signal`, `ZKABI2.KABIOperation.audit` | `ZerOS-PRO/Kernel/Proc/proc.obr`<br>`ZerOS-PRO/Kernel/Exec/guestsvc.obr`<br>`ZerOS-PRO/Kernel/Sys/session.obr` |
| `fault.sandbox` | fault | guest-combination | `ZSP2.SPOperation.status`, `ZSP2.SPOperation.destroy`, `ZKABI2.KABIOperation.wait` | `ZerOS-PRO/Hardware/Sandbox/Bootstrap/SandboxRuntime.ts`<br>`ZerOS-PRO/Hardware/Sandbox/Provider/ReferenceSandboxProvider.ts`<br>`ZerOS-PRO/Hardware/Sandbox/Config/SandboxConfig.ts` |
| `fault.device.lost` | fault | guest-combination | `ZXD2.XDOperation.cancel`, `ZXD2.XDOperation.wait`, `ZXD2.Status.LOST`, `ZBAR2.BAROperation.region` | `ZerOS-PRO/Hardware/Expansion/Host/Zxd2Device.ts`<br>`ZerOS-PRO/Hardware/Motherboard/Host/FaultDelivery.ts`<br>`ZerOS-PRO/Hardware/Cpu/Native/NativeCore.ts` |
| `boot.diagnostics` | boot | guest-combination | `ZKABI2.KABIOperation.open`, `ZKABI2.KABIOperation.read`, `ZKABI2.KABIOperation.spawn`, `ZKABI2.KABIOperation.exit`, `ZKABI2.KABIOperation.write` | `ZerOS-PRO/Kernel/Test/bootcheck.obr`<br>`ZerOS-PRO/Kernel/Init/bootlog.obr` |

## 库、设备、命令选项与消费者

- 活动库/驱动文件：569 个（含 `Compiler/ObrCompiler/lib/obr` 与 `Driver` 的 `.mr/.obr`，全部 guest-combination）。
- legacy userland 副本：62 个，全部不在构建目标源集合中。
- 平台设备：1 个（来自 `MachineSpec.json`）；协议端点：20 个。
- 命令：199 个（全部绑定 `ztrace-corpus.json`），选项字面量：1528 个，逐项列于 JSON。

| 协议 | 登记消费者 | 源码 ID 引用 | 构建源消费者 |
| --- | ---: | ---: | ---: |
| `ZMP2` | 1 | 59 | 4 |
| `ZVHP2` | 1 | 18 | 0 |
| `ZCP3` | 1 | 76 | 1 |
| `ZGP2` | 1 | 22 | 2 |
| `ZDP2` | 1 | 8 | 0 |
| `ZKP2` | 2 | 25 | 4 |
| `ZPP2` | 2 | 26 | 4 |
| `ZXP2` | 1 | 6 | 0 |
| `ZXD2` | 1 | 37 | 4 |
| `ZSP2` | 1 | 6 | 0 |
| `ZNP2` | 1 | 20 | 2 |
| `ZNC2` | 1 | 28 | 0 |
| `ZBAR2` | 1 | 46 | 1 |
| `ZIRQ2` | 1 | 44 | 0 |
| `ZDMA2` | 1 | 28 | 1 |
| `ZIOMMU2` | 1 | 30 | 1 |
| `ZRNG2` | 1 | 16 | 2 |
| `ZKABI2` | 2 | 2 | 0 |
| `ZPMM2` | 1 | 4 | 0 |
| `ZCLK2` | 1 | 10 | 0 |

构建守卫：旧协议 ID 命中=0，legacy userland 副本进入构建=0；旧服务调用点（显式取消）17 处单列于 JSON 并由 `i2-toolchain-scan` 持续追踪。

## 复现

```sh
node Toolchain/operation-inventory.mjs --write
node Toolchain/operation-inventory.mjs --check
node Toolchain/operation-inventory.test.mjs
```

