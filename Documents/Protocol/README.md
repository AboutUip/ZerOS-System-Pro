# ZerOS 全栈协议 · 2026-12-13

这是重写目标，不描述当前程序能否启动。旧标识全部撤销，禁止双解码、旧字段回落或按旧常量截断。仅 [protocols.json](./protocols.json) 活跃行和 [Software/formats.json](./Software/formats.json) 可被宣告；tombstones 仅防复用。consumers 是迁移接点，consumerPhase 仅为符号检查阶段，均不等于实现符合。

阅读顺序：[能力、字节与队列](./PhysicalHardware/Expansion/Wire.md) → [整机交接](./PhysicalHardware/PluggableVirtualHardware/ZVHP2.md) → [设备目录](./PhysicalHardware/README.md) → [软件格式与命令](./Software/README.md) → [内核文本](./Kernel/README.md) → [一致性向量](./Conformance.md)。

[Registry.md](./Registry.md) 按身份索引。编码以各 Registry > Index > 正文摘要，正文行为与登记共同生效；冲突阻止发布。schema 为配置字段与编码清单，正文和表的 SHA-256 分别按 UTF-8 LF 文件和 JSON.stringify(tables) 计算。

|标识|全名|范围|
|---|---|---|
|[ZMP2](./PhysicalHardware/Memory/ZMP2.md)|ZerOS Memory Protocol|64 位字节寻址、稀疏映射与可见性|
|[ZVHP2](./PhysicalHardware/PluggableVirtualHardware/ZVHP2.md)|ZerOS Virtual Hardware Pluggable Protocol|整机拓扑、能力发现与引导交接|
|[ZCP3](./PhysicalHardware/Cpu/ZCP3.md)|ZerOS CPU Protocol|ZAP 统一指令、上下文与异步执行|
|[ZGP2](./PhysicalHardware/Gpu/ZGP2.md)|ZerOS GPU Protocol|驻留图形资源、批绘制、计算与时间线|
|[ZDP2](./PhysicalHardware/Display/ZDP2.md)|ZerOS Display Protocol|多输出、损伤区域与呈现反馈|
|[ZKP2](./PhysicalHardware/Keyboard/ZKP2.md)|ZerOS Keyboard Protocol|键盘、组合输入与失步恢复|
|[ZPP2](./PhysicalHardware/Pointer/ZPP2.md)|ZerOS Pointer Protocol|指针采样、相对位移与滚轮|
|[ZXP2](./PhysicalHardware/Expansion/ZXP2.md)|ZerOS Expansion Port Protocol|逻辑端口、多队列绑定与热拔插|
|[ZXD2](./PhysicalHardware/Expansion/ZXD2.md)|ZerOS Expansion Data Exchange Protocol|统一二进制提交、完成与流控|
|[ZCR1](./PhysicalHardware/Expansion/ZCR1.md)|ZerOS Cryptographic Operations Protocol|密钥协商、认证加解密、消息认证与验签|
|[ZSP2](./PhysicalHardware/Sandbox/ZSP2.md)|ZerOS Sandbox Protocol|隔离程序运行与资源结算|
|[ZNP2](./PhysicalHardware/Nas/ZNP2.md)|ZerOS NAS Protocol|二进制文件、目录快照与持久化|
|[ZNC2](./PhysicalHardware/Nic/ZNC2.md)|ZerOS NIC Protocol|内链批传、外链帧与收发队列|
|[ZBAR2](./PhysicalHardware/Bus/ZBAR2.md)|ZerOS BAR Protocol|资源窗口、寄存器与门铃|
|[ZIRQ2](./PhysicalHardware/Bus/ZIRQ2.md)|ZerOS IRQ Protocol|向量路由、合并与无丢失唤醒|
|[ZDMA2](./PhysicalHardware/Bus/ZDMA2.md)|ZerOS DMA Protocol|批量 DMA、散聚与完成|
|[ZIOMMU2](./PhysicalHardware/Bus/ZIOMMU2.md)|ZerOS IOMMU Protocol|设备地址域与区间租约|
|[ZRNG2](./PhysicalHardware/Entropy/ZRNG2.md)|ZerOS Random Protocol|随机字节流与健康状态|
|[ZKABI2](./PhysicalHardware/Cpu/ZKABI2.md)|ZerOS Kernel ABI|内核服务、进程、文件与异步事件|
|[ZPMM2](./PhysicalHardware/Memory/ZPMM2.md)|ZerOS Physical Memory Manager|按需提交、分区分配与资源回收|
|[ZCLK2](./PhysicalHardware/Clock/ZCLK2.md)|ZerOS Clock Protocol|绝对期限、事件计时与记账|
