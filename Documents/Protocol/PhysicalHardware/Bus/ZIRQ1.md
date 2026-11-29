# ZerOS IRQ Protocol（ZIRQ1）

> 文档路径：`Documents/Protocol/PhysicalHardware/Bus/ZIRQ1.md`
> 规范状态：**规范性（Normative）**
> 协议全名：ZerOS IRQ Protocol
> 协议短名：`ZIRQ`
> 协议标识：`ZIRQ1`

## 1. 范围

32 线电平中断控制器、优先级/亲和性、MSI 折叠、EOI 与 mask/ack 合同。

## 2. 寄存器

kernel-only MMIO；MMIO 32-bit 小端、自然对齐。

| 偏移 | 寄存器 |
|---|---|
| `0x000` | `MAGIC` = `"ZIRQ"` |
| `0x004` | `ABI` |
| `0x008` | `LINE_COUNT` = 32 |
| `0x00C` | `CAPS` |
| `0x010` | `RAW_STATUS` |
| `0x014` | `PENDING` |
| `0x018` | `ACTIVE` |
| `0x01C` | `MASK` |
| `0x020` | `EOI`（只由 CPU `irq.eoi` 写） |
| `0x024` | `SPURIOUS` W1C |
| `0x028` | `MISSED` W1C |
| `0x100+4n` | `PRIO[n]`，n=0..31 |
| `0x180+8n` | `AFFINITY[n]` 64-bit CPU mask |
| `0x280/0x284` | `MSI_ADDR_LO/HI` |
| `0x288+4n` | `MSI_DATA[n]` |

## 3. EOI 与电平

- 边沿：top half mask/ack/EOI，然后唤醒。
- 电平：top half mask/ack/唤醒，不 EOI；驱动清源、写 `irq_ack`，再 `irq.eoi`/unmask。
- 内部向量（timer/IPI/spurious）不经过 ZIRQ1 EOI；spurious 入口必须 unmask。
- 内核 double EOI → `#IRQ` panic；用户对非 active/非委派线 EOI → `-EINVAL` + 审计。
- `IRQ_NEST == 0` 才能上下文切换；top half ≤5 µs。

## 4. 规范来源

完整寄存器/验收/回退见 `ADR-013` 与 `Hardware-Contract`。
