# 总线与设备协议

本目录是设备 BAR、IRQ 控制器、DMA 环和 IOMMU 的对外协议索引。机器可读登记表是 [../../protocols.json](../../protocols.json)。

| 标识 | 全名 | 管什么 | 正文 |
|---|---|---|---|
| **ZBAR1** | ZerOS BAR Protocol | 设备 BAR/能力/MMIO | [ZBAR1.md](./ZBAR1.md) |
| **ZIRQ1** | ZerOS IRQ Protocol | 32 线电平 IRQ/优先级/亲和性/EOI | [ZIRQ1.md](./ZIRQ1.md) |
| **ZDMA1** | ZerOS DMA Protocol | 32 B 描述符环/门铃/完成 | [ZDMA1.md](./ZDMA1.md) |
| **ZIOMMU1** | ZerOS IOMMU Protocol | 每设备域/32-bit IOVA/fault/invalidate | [ZIOMMU1.md](./ZIOMMU1.md) |

公共合同见 `Hardware-Contract`；设备总线 ADR 见 `ADR-013`。
