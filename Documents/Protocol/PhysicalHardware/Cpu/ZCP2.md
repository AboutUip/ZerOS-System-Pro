# ZerOS ZCP2 CPU Protocol（ZCP2）

> 文档路径：`Documents/Protocol/PhysicalHardware/Cpu/ZCP2.md`
> 规范状态：**规范性（Normative）**
> 协议全名：ZerOS ZCP2 CPU Protocol
> 协议短名：`ZCP`
> 协议标识：`ZCP2`

## 1. 范围

ZCP2 的 16 GPR、syscall ABI v2、trap/IRQ 入口、256 B trap frame、MMU/PTE/TLB、特权与 `#PRIV` 门禁。

## 2. 寄存器与 ABI

- 16 个 64-bit GPR：`rax, rcx, rdx, rbx, rsp, rbp, rsi, rdi, r8–r15`。
- syscall：`rax` 号；参数 `rdi, rsi, rdx, r10, r8, r9`；第 7 个起用户栈；`rax` 返回结果/`[-4095,-1]` errno；`sp` 保留；其余 GPR clobbered。
- ZAP 文本 `r0–r7` 是固定别名，不是原生编号。

## 3. Trap/IRQ

- 每层 256 B = 64 B 硬件帧（`pc,sp,flags,cause,error,cap,aux,reserved`）+ 192 B `pt_regs`（16 GPR + 8 metadata）。
- `Thread.trapFrame` 最外层、`Thread.ksp` live rsp、`Thread.current_pt_regs` 最内层；尾部/IRQ 栈见 ADR-001/002。
- 外部 IRQ 32 线由 ZIRQ1 管理；边沿 top-half EOI，电平 BH/驱动清源后 `irq.eoi`/unmask；内部向量 EOI-free。

## 4. MMU/PTE/TLB

- 32-bit 字节 VA、2 级页表、4 KiB 页、16-bit ASID（无 PCID）。
- PTE：P/R/W/X/U/G/A/D、MAT 8–9、`PROT_NONE` 10、`COW` 11、PFN 12+；权限两级 AND；W^X 强制。
- `tlb.inv`/`tlb.inv.asid`/`tlb.inv.all`；shootdown ack 前不释放 PTE/页/ASID。

## 5. 规范来源

完整语义/验收见 `ADR-002`、`ADR-001`、`Sync-Contract.md`、`CallingConvention.md`。
