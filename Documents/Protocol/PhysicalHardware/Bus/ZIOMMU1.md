# ZerOS IOMMU Protocol（ZIOMMU1）

> 文档路径：`Documents/Protocol/PhysicalHardware/Bus/ZIOMMU1.md`
> 规范状态：**规范性（Normative）**
> 协议全名：ZerOS IOMMU Protocol
> 协议短名：`ZIOMMU`
> 协议标识：`ZIOMMU1`

## 1. 域与地址

- 每设备实例一个域；32-bit IOVA、2 级 4 KiB 页表、默认拒绝、无 identity map。
- IOVA `0–64 KiB` 为 NULL guard；设备 MMIO 不进入 DMA 域。
- `dma_map` **只接受 `dev_arena_alloc` 分配的 arena 页**并映射到域；v1 不 pin/map 任意用户页或内核页；`dma_unmap` 用 cookie 匹配并等完成或 quiesce。

## 2. 控制/状态

kernel-only 平台块；`MachineSpec.iommu` 描述基址、fault IRQ、域数。寄存器/操作至少包含：`CTRL`、`STATUS`、`FAULT_STATUS`、`FAULT_ADDR`、`FAULT_DOMAIN`、`FAULT_IRQ`、`INVALIDATE`、`INVALIDATE_ADDR`、`INVALIDATE_DOMAIN`、`INVALIDATE_COMPLETE`、`DOMAIN_COUNT`。

## 3. Fault 与销毁

- fault：冻结域、记录 `{device,iova,reason}`、投平台 IRQ、标记绑定者 faulted；不自动重映射。
- 恢复只能 reset 设备 + 重建域；重复 fault 隔离并审计。
- 销毁顺序：mask IRQ → `DMA_ENABLE=0` → reset → quiesce ≤100 ms 端到端 → `INVALIDATE_COMPLETE` → 释放 IOVA/页表 → 释放绑定。
- 等 `INVALIDATE_COMPLETE` 前不得释放 PTE/页/ASID；超时 panic/quarantine。

## 4. 规范来源

完整语义/测试见 `ADR-013` 与 `Hardware-Contract`。
