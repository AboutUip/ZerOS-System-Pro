# ZBIN 固件与 CPU 交接

`Toolchain/Build/Plan.mjs` 的 `firmwareTargets()` 为 Logo、Load、Bios 构建
`--freestanding` 的 **ZBIN v1**（kind 1）。内核也使用 kind 1，库使用 kind 2，
受限驱动使用 kind 3。主板先核验整组 ROM，运行 Logo、启动扩展口，再安装 Load
并启动 Bios；Bios 倒计时后调度 `MachineLoaderCore`。

## 地址单位

物理机器的最低层仍是一条按位编号的总线。主板、内存和 CPU 在这条总线上读写
位、八位组和整数；地址线单位由 `MachineSpec.addressUnit` 声明。监督程序的
`bound`、`install`、`attach`、`entry`、映射、SQ/CQ、向量和固件交接字段全部是
**字节地址和字节长度**。CPU 运行时只在物理总线适配边界把字节坐标换算成位坐标，
并在反向换算前检查整除。协议字段的位掩码、页号和 `sizeof/offsetof` 的位数仍
保持各自协议单位，不能把它们当成地址。

## 内核交接

Load 从 NAS 读取 `/kernel/start` 到机器布局预留的独占暂存区，检查实读长度、
关闭句柄并检查 ZBIN 角色和 `imagecheck`。CPU 的 `install` 对映像快照完成解析、
重定位及安装；成功后 Load 调度 `MachineResidentCore`。

当前仍使用共享交接字，以下是相对共享低地址区的**字节偏移**，属于固件和监督态：

| 偏移 | 作用 |
| ---: | --- |
| 744 | 内核发布装入完成（1）；Load 失败写 2，Bios 显示错误并停机 |
| 784 | 内核请求固件停笔 |
| 792 | Bios 应答后停止绘制，内核收到确认才清屏 |
| 824 | 主板发布的前台中断通知字 |
| 912 | 启动阶段探针，独立于实际交接 |

完整 ZVHP2 启动块迁移完成前，共享字仍是实际交接路径。

## 受管模块与任务

模块装载分为 OS 42 `attach(core, base, size, name, nameBytes)` 和
OS 37 `install(core, base, size)` 两步。`base`、`size`、名称地址和名称长度均为字节
单位。候选批次按名称去重，失败时整体丢弃该核心的候选批次，原安装、启动块和
挂起请求继续有效。受管用户映像由监督程序先 `bound` 再 `install`，在首次调度前
以 `entry(core,address,bytes)` 一次性发布只读、不可执行的启动块；CPU 经 r1
交付其地址。启动块在窗口前 2 MiB 内，按 8 B 对齐且至少 40 B；用户映像区从
`origin + 4 MiB` 开始，窗口上界为 `origin + span`。

任务提交使用 96 B SQ、64 B CQ 和字节向量；输入和输出各最多 64 个向量，每侧合计最多 1 MiB。
CPU 检查每个区间是否属于当前任务、是否
重叠，以及是否碰撞受保护的控制结构；监督程序解释操作码和对象授权。请求完成
后由 `pass` 校验容量并发布 CQ。捕获包含安装、寄存器、等待请求和回复状态；
`restore` 只能由同一进程窗口消费对应上下文槽一次，`dropContext` 释放未恢复的
槽。成功 exec 或退出会撤销旧任务的设备资源和映射。

匿名内存通过 `mapRange` 建立、收窄或撤销。fork 对私有可写页采用写时复制，已
授权的共享页保留同一对象和代次。线程共享进程的映像、文件表和窗口，但拥有独立
调度状态、上下文槽和执行租约；主线程退出时由仍存活的线程接任进程的执行入口。

GPU 离屏队列是授权端点 9 的独立设备资源，使用 OS 50 的监督传输；它不借用显示
流，也不授予屏幕、输入或原始帧缓冲权限。

## 作业边界

`launchJob` 是 ZKABI2 的登记操作 100，接收 placement、TTY、模式和阶段数组，
在首条用户指令前原子建立作业组、传递句柄并按需交接前台。操作 100 及之前的
ZKABI2 操作已经登记，仍处于联调阶段；登记不等于最终验收。作业的 stdin、stdout、
stderr、控制终端、进程组和前台权由内核在交接时绑定，应用不能通过地址或旧服务号
绕过授权。

相关操作的正式编号、字段单位和错误语义见只读的
[ZKABI2 登记表](../../Documents/Protocol/PhysicalHardware/Cpu/KABIOperationRegistry.md)。
