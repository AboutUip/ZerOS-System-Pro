# ZerOS DMA Protocol（ZDMA1）

> 文档路径：`Documents/Protocol/PhysicalHardware/Bus/ZDMA1.md`
> 规范状态：**规范性（Normative）**
> 协议全名：ZerOS DMA Protocol
> 协议短名：`ZDMA`
> 协议标识：`ZDMA1`

## 1. 描述符

唯一 32 B 布局；类协议不得改：

| 偏移 | 字段 |
|---|---|
| `0x00` | `IOVA_LO` |
| `0x04` | `IOVA_HI`（v1=0） |
| `0x08` | `LENGTH`（1–1 MiB） |
| `0x0C` | `FLAGS`：TO_DEV/FROM_DEV/IE/FENCE/FIRST/LAST |
| `0x0E` | `STATUS`：OWN/DONE/ERROR/CANCELLED |
| `0x10` | `COOKIE` u64 |
| `0x18` | `RESERVED` 8 B，必须 0 |

## 2. 环

- 每队列 2–4096 个描述符，2 的幂、IOVA 连续；容量 N−1。
- 寄存器：`RING_BASE_LO/HI`、`RING_SIZE`、`HEAD`（RO）、`TAIL`（doorbell）、`COMPLETED`、`DMA_STATUS`、`DMA_ENABLE`、`ERROR_CODE`。
- 不变量：`HEAD = used.idx mod N`，`COMPLETED = used.idx`；`used.idx` 是唯一进度源。
- 门铃：每队列 4 KiB user doorbell page，只写 `TAIL`；内核 `dma.submit` 是等价批量路径。

## 3. 顺序、隔离与 reset

- 同队列不得越序；跨队列无顺序；`dma_unmap` 等完成或 quiesce。
- 隔离边界是每设备 IOMMU 域；描述符 IOVA 必须已映射且方向匹配。
- reset/销毁：mask IRQ → `DMA_ENABLE=0` → reset → quiesce ≤100 ms 端到端 → `INVALIDATE_COMPLETE` → 释放 IOVA/页表。
- v1 只接受 I/O-coherent；非 coherent 拒绝绑定。

## 4. 规范来源

完整语义/测试见 `ADR-013` 与 `Hardware-Contract`。
