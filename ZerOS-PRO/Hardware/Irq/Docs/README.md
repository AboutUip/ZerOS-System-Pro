# IRQ 硬件边界

IRQ 控制器是物理设备。寄存器页和 MSI 门铃页由 `MachineSpec.json` 与生成布局
定义；监督侧通过字节地址访问，寄存器使用 32 位访问和 4 B 对齐。物理桥在访问底层
位总线时换算地址；寄存器位掩码和门铃线号保留原义。布局及完成/EOI 规则见
[ZIRQ2](../../../../Documents/Protocol/PhysicalHardware/Bus/ZIRQ2.md)。

CPU 的 `irqWaitGeneration`、`irqWaitArm`、`irqWaitTake`、`irqWaitCancel` 是
监督操作，按核心、线号、等待令牌和代次协调等待。用户和驱动通过获准的 ZKABI2
句柄以 `read` 或 `watch` 等待设备事件。设备通道撤权后使其待决请求重新判定，
无需把物理线或寄存器映射给进程。

IRQ 线、控制器寄存器、CPU 核心保持位和设备邮箱是四个不同边界：IRQ 控制器只
报告线状态，CPU 运行时负责核心调度，DeviceBus 负责设备邮箱，内核负责将事件
交给拥有授权的进程。ZCP3 的外部中断向量入口来自已安装的系统 ZBIN 导出，
与定时器和 IPI 分开。`Hardware/Irq/Test` 提供控制器与等待队列的隔离测试。
