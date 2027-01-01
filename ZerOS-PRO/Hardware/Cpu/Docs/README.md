# 官方 CPU

`ZerOS.Hardware.Cpu` 执行 ZCP3 指令。启动固件、监督程序和应用使用 ZBIN v1。`install` 从监督内存按字节快照主映像，`attach` 同时快照指定名称与库映像。候选批次由装入事务消费。调度前目标保持暂停，装入失败保留原执行上下文。

## 地址与设备

监督程序的地址、范围、记录偏移、查询返回的窗口起点和长度都以字节计。低地址 `[0, Machine.LineBytes)` 通过 `makeMachinePhysicalBridgeMapping` 访问物理内存和设备，禁止取指。高地址的映像、栈与陷入帧按安装时的映射访问。`CpuRuntime` 在接入位总线处换算地址，反向换算先检查整除；访问宽度、元素数、页号和位掩码遵守各自协议。

`bound` 设置字节窗口。`mmap` 返回字节地址，`munmap` 使用同一地址和长度。TVBR 按 4 KiB 对齐，表项间隔 16 B。共享锁偏移按 8 B 对齐，时钟计数器以 4 B 低字、4 B 高字顺序读取。固件交接字段见[引导说明](../../../Boot/README.md)。

## 受保护任务

内核经 `entry` 发布只读启动块，经 `request` 取得在途 SQ。`mapRange`、`taskTransfer`、`taskBranch`、`moduleCommit`、`moduleSymbol` 使用字节坐标，按挂载窗口、请求和映射代次校验。OS 52 `taskBranch` 建立线程或 fork 上下文：线程共享内存并使用独立栈；fork 对私有可写 RAM 写时复制，已绑定的共享页保留同代、同对象偏移的后备。`restore` 消费上下文槽，OS 53 `dropContext` 释放尚未换入的槽。进程、文件授权及 `launchJob` 的组与前台提交由[内核](../../../Kernel/Docs/README.md)处理，编号与 CPU 的 OS 操作号分别登记。

停机时 CPU 线程把这一颗核心最近一次停下的记录交给主板，主板再交给页面。页面控制台用 `ZerOSCoreStop(核心号)` 读取。没有停过则是 `null`。字段是 `Core`、`Reason`、`Index`、`Op`、`Detail`。`Reason` 为 0 是结束或 halt，1 是让出、时间片或抢占，2 是在等系统调用，3 是执行失败。3 不写进查询字段 11，也不进客程序能读的内存。`Index` 是指令编号，对得上 `obrc -debug` 的对照表；CPU 不读那份文件。`Op` 是操作名，序列走到头时是空串。`Detail` 是失败原文，其它时候是空串。只保留当前这一条，没有调用栈。引导画面不画它。`waitMessage` 换掉 `onmessage` 之后，后来的停机仍然送到页面。
