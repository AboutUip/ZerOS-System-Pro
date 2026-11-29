# ZerOS Physical Memory Manager（ZPMM1）

> 文档路径：`Documents/Protocol/PhysicalHardware/Memory/ZPMM1.md`
> 规范状态：**规范性（Normative）**
> 协议全名：ZerOS Physical Memory Manager
> 协议短名：`ZPMM`
> 协议标识：`ZPMM1`

## 1. 范围

内核物理页分配器：`struct page` 32 B、页引用/映射计数、直接映射、页表预算、OOM/ENOMEM 回滚。

## 2. 合同

- 512 MiB 物理、131072 个 4 KiB 页；`struct page` 32 B × 131072 = 4 MiB。
- 页 `refcount` 负责生命周期，`mapcount` 负责 PTE 映射数；PTE 条目本身不单独引用计数。
- 直接映射 `0xC0000000 + phys`，NX；内核映像高地址别名；MMIO 不进直接映射。
- 页表预算 24 MiB 用户 + 1 MiB 内核；耗尽先回收空 PTE 页，再 `ENOMEM`/`SIGSEGV`，不 OOM kill。
- 分配失败必须回滚半初始化对象；`GFP_KERNEL`/`GFP_ATOMIC` 预算与 `kstat` 暴露。

## 3. 规范来源

`ADR-003`、`ADR-001`、`Sync-Contract.md`。
