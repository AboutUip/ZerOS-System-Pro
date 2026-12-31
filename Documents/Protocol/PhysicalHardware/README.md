# 设备、执行与服务

先读 [Wire](./Expansion/Wire.md)，再按端点查找；每页引用的登记和布局是规范的一部分。

|标识|全名|范围|
|---|---|---|
|[ZMP2](./Memory/ZMP2.md)|ZerOS Memory Protocol|64 位字节寻址、稀疏映射与可见性|
|[ZVHP2](./PluggableVirtualHardware/ZVHP2.md)|ZerOS Virtual Hardware Pluggable Protocol|整机拓扑、能力发现与引导交接|
|[ZCP3](./Cpu/ZCP3.md)|ZerOS CPU Protocol|ZAP 统一指令、上下文与异步执行|
|[ZGP2](./Gpu/ZGP2.md)|ZerOS GPU Protocol|驻留图形资源、批绘制、计算与时间线|
|[ZDP2](./Display/ZDP2.md)|ZerOS Display Protocol|多输出、损伤区域与呈现反馈|
|[ZKP2](./Keyboard/ZKP2.md)|ZerOS Keyboard Protocol|键盘、组合输入与失步恢复|
|[ZPP2](./Pointer/ZPP2.md)|ZerOS Pointer Protocol|指针采样、相对位移与滚轮|
|[ZXP2](./Expansion/ZXP2.md)|ZerOS Expansion Port Protocol|逻辑端口、多队列绑定与热拔插|
|[ZXD2](./Expansion/ZXD2.md)|ZerOS Expansion Data Exchange Protocol|统一二进制提交、完成与流控|
|[ZCR1](./Expansion/ZCR1.md)|ZerOS Cryptographic Operations Protocol|密钥协商、认证加解密、消息认证与验签|
|[ZSP2](./Sandbox/ZSP2.md)|ZerOS Sandbox Protocol|隔离程序运行与资源结算|
|[ZNP2](./Nas/ZNP2.md)|ZerOS NAS Protocol|二进制文件、目录快照与持久化|
|[ZNC2](./Nic/ZNC2.md)|ZerOS NIC Protocol|内链批传、外链帧与收发队列|
|[ZBAR2](./Bus/ZBAR2.md)|ZerOS BAR Protocol|资源窗口、寄存器与门铃|
|[ZIRQ2](./Bus/ZIRQ2.md)|ZerOS IRQ Protocol|向量路由、合并与无丢失唤醒|
|[ZDMA2](./Bus/ZDMA2.md)|ZerOS DMA Protocol|批量 DMA、散聚与完成|
|[ZIOMMU2](./Bus/ZIOMMU2.md)|ZerOS IOMMU Protocol|设备地址域与区间租约|
|[ZRNG2](./Entropy/ZRNG2.md)|ZerOS Random Protocol|随机字节流与健康状态|
|[ZKABI2](./Cpu/ZKABI2.md)|ZerOS Kernel ABI|内核服务、进程、文件与异步事件|
|[ZPMM2](./Memory/ZPMM2.md)|ZerOS Physical Memory Manager|按需提交、分区分配与资源回收|
|[ZCLK2](./Clock/ZCLK2.md)|ZerOS Clock Protocol|绝对期限、事件计时与记账|
