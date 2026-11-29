# 硬件协议

本目录是对外硬件协议。第三方从这里进入各协议的索引。登记表优先于索引，索引优先于正文里的摘要。

机器可读登记表是 [../protocols.json](../protocols.json)，可读快照是 [../Registry.md](../Registry.md)。

| 标识 | 全名 | 管什么 | 索引 |
|------|------|--------|------|
| **ZMP1** | ZerOS Memory Protocol | 内存 | [Memory](./Memory/README.md) |
| **ZVHP1** | ZerOS Virtual Hardware Pluggable Protocol | 可插拔插座 | [PluggableVirtualHardware](./PluggableVirtualHardware/README.md) |
| **ZCP1** | ZerOS CPU Protocol | CPU 与 ZAP | [Cpu](./Cpu/README.md) |
| **ZGP1** | ZerOS GPU Protocol | 显卡 | [Gpu](./Gpu/README.md) |
| **ZDP1** | ZerOS Display Protocol | 显示器 | [Display](./Display/README.md) |
| **ZKP1** | ZerOS Keyboard Protocol | 键盘（7 字 + 关联号） | [Keyboard](./Keyboard/README.md) |
| **ZPP1** | ZerOS Pointer Protocol | 鼠标（7 字 + 关联号） | [Pointer](./Pointer/README.md) |
| **ZXP1** | ZerOS Expansion Port Protocol | 扩展口 | [Expansion](./Expansion/README.md) |
| **ZXD1** | ZerOS Expansion Data Exchange Protocol | 扩展口数据交换 | [Expansion](./Expansion/README.md) |
| **ZSP1** | ZerOS Sandbox Protocol | 沙盒 | [Sandbox](./Sandbox/README.md) |
| **ZNP1** | ZerOS NAS Protocol | NAS | [Nas](./Nas/README.md) |
| **ZNC1** | ZerOS NIC Protocol | 网卡（原始以太网帧） | [Nic](./Nic/README.md) |
| **ZBAR1** | ZerOS BAR Protocol | 设备 BAR/MMIO | [Bus](./Bus/README.md) |
| **ZIRQ1** | ZerOS IRQ Protocol | IRQ 控制器 | [Bus](./Bus/README.md) |
| **ZDMA1** | ZerOS DMA Protocol | DMA 环 | [Bus](./Bus/README.md) |
| **ZIOMMU1** | ZerOS IOMMU Protocol | IOMMU 域 | [Bus](./Bus/README.md) |
| **ZRNG1** | ZerOS Random Protocol | TRNG/熵 | [Entropy](./Entropy/README.md) |
| **ZCP2** | ZerOS ZCP2 CPU Protocol | ZCP2 CPU/ABI | [Cpu](./Cpu/README.md) |
| **ZKABI1** | ZerOS Kernel ABI | 内核 ABI | [Cpu](./Cpu/README.md) |
| **ZPMM1** | ZerOS Physical Memory Manager | 物理内存 | [Memory](./Memory/README.md) |
| **ZCLK1** | ZerOS Clock Protocol | 时钟/timer | [Clock](./Clock/README.md) |

协议标识、全名和短名的规则见 [../Registry.md](../Registry.md) §1。版本只由标识末尾的主版本号表示一次，正文和索引不再写 `vN` 或第 `N` 版。

内核文本在 [../Kernel/README.md](../Kernel/README.md)，不属于硬件设备协议。
