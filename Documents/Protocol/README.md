# 协议

第三方只读本目录。实现代码不是规范。登记表优先于索引，索引优先于正文里的摘要。封闭数值留在正文里。

机器可读登记表是 [protocols.json](./protocols.json)，可读快照是 [Registry.md](./Registry.md)。软件格式登记表是 [Software/formats.json](./Software/formats.json)。

## 命名

每个协议只有一个版本化标识：

```text
标识 = 短名 + 主版本号
ZCP1 = ZCP + 1
```

标识必须匹配 `^Z[A-Z]{1,6}[1-9][0-9]*$`。

| 名称 | 示例 | 规则 |
|---|---|---|
| 全名 | `ZerOS CPU Protocol` | 英文规范名，首次出现必须写全 |
| 短名 | `ZCP` | 稳定缩写，不带版本 |
| 标识 | `ZCP1` | 短名 + 主版本号，代码和文档逐字一致 |
| 中文名 | `CPU 协议` | 仅供中文阅读，不替代全名或标识 |

版本只由标识末尾的主版本号表示一次。标题、页眉、索引和正文禁止再写 `v1`、`第 1 版` 或 `ZCP1 v1`。主版本变化产生新标识（如 `ZCP2`），旧标识不重用；同一主版本内的文字修订不改变标识。

软件格式的 magic（如 `ZPB1`）不是协议标识；末尾数字是历史 magic 的一部分，不是版本。格式版本由头部 `formatVersion` 字段单独给出。

## 硬件协议

| 标识 | 全名 | 管什么 | 索引 |
|------|------|--------|------|
| **ZMP1** | ZerOS Memory Protocol | 内存 | [Memory](./PhysicalHardware/Memory/README.md) |
| **ZVHP1** | ZerOS Virtual Hardware Pluggable Protocol | 可插拔插座 | [PluggableVirtualHardware](./PhysicalHardware/PluggableVirtualHardware/README.md) |
| **ZCP1** | ZerOS CPU Protocol | CPU 与 ZAP | [Cpu](./PhysicalHardware/Cpu/README.md) |
| **ZGP1** | ZerOS GPU Protocol | 显卡 | [Gpu](./PhysicalHardware/Gpu/README.md) |
| **ZDP1** | ZerOS Display Protocol | 显示器 | [Display](./PhysicalHardware/Display/README.md) |
| **ZKP1** | ZerOS Keyboard Protocol | 键盘（7 字 + 关联号） | [Keyboard](./PhysicalHardware/Keyboard/README.md) |
| **ZPP1** | ZerOS Pointer Protocol | 鼠标（7 字 + 关联号） | [Pointer](./PhysicalHardware/Pointer/README.md) |
| **ZXP1** | ZerOS Expansion Port Protocol | 扩展口 | [Expansion](./PhysicalHardware/Expansion/README.md) |
| **ZXD1** | ZerOS Expansion Data Exchange Protocol | 扩展口数据交换 | [Expansion](./PhysicalHardware/Expansion/README.md) |
| **ZSP1** | ZerOS Sandbox Protocol | 沙盒 | [Sandbox](./PhysicalHardware/Sandbox/README.md) |
| **ZNP1** | ZerOS NAS Protocol | NAS | [Nas](./PhysicalHardware/Nas/README.md) |
| **ZNC1** | ZerOS NIC Protocol | 网卡（原始以太网帧） | [Nic](./PhysicalHardware/Nic/README.md) |
| **ZBAR1** | ZerOS BAR Protocol | 设备 BAR/MMIO | [Bus](./PhysicalHardware/Bus/README.md) |
| **ZIRQ1** | ZerOS IRQ Protocol | IRQ 控制器 | [Bus](./PhysicalHardware/Bus/README.md) |
| **ZDMA1** | ZerOS DMA Protocol | DMA 环 | [Bus](./PhysicalHardware/Bus/README.md) |
| **ZIOMMU1** | ZerOS IOMMU Protocol | IOMMU 域 | [Bus](./PhysicalHardware/Bus/README.md) |
| **ZRNG1** | ZerOS Random Protocol | TRNG/熵 | [Entropy](./PhysicalHardware/Entropy/README.md) |
| **ZCP2** | ZerOS ZCP2 CPU Protocol | ZCP2 CPU/ABI | [Cpu](./PhysicalHardware/Cpu/README.md) |
| **ZKABI1** | ZerOS Kernel ABI | 内核 ABI | [Cpu](./PhysicalHardware/Cpu/README.md) |
| **ZPMM1** | ZerOS Physical Memory Manager | 物理内存 | [Memory](./PhysicalHardware/Memory/README.md) |
| **ZCLK1** | ZerOS Clock Protocol | 时钟/timer | [Clock](./PhysicalHardware/Clock/README.md) |

## 软件协议

| 家族 | 全名 | 管什么 | 索引 |
|------|------|--------|------|
| **Software** | ZerOS Software Format and Command Interface | 程序映像、目标文件、动态库、驱动、文件识别、命令接口 | [Software](./Software/README.md) |

硬件协议的总表在 [PhysicalHardware](./PhysicalHardware/README.md)。内核与显卡之间的文本契约不在上表里：[Utf8](./Kernel/README.md)。软件格式与命令协议在 [Software](./Software/README.md)，机器登记表是 `Software/formats.json`。
