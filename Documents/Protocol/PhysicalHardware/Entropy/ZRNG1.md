# ZerOS Random Protocol（ZRNG1）

> 文档路径：`Documents/Protocol/PhysicalHardware/Entropy/ZRNG1.md`
> 规范状态：**规范性（Normative）**
> 协议全名：ZerOS Random Protocol
> 协议短名：`ZRNG`
> 协议标识：`ZRNG1`

## 1. 设备

主板平台 TRNG：BAR0 第 0 页 ZBAR1，`REG_BLOCK` 在 `0x1000`；无 DMA、无 MSI、无用户映射；一条电平 IRQ。寄存器偏移相对 `REG_BLOCK`。

## 2. 寄存器（REG_BLOCK 相对）

`MAGIC`、`VERSION`、`CAPS`、`CONTROL`、`STATUS`、`IRQ_STATUS`、`IRQ_MASK`、`FIFO_LEVEL`、`DATA`、`HEALTH_STATUS`、`HEALTH_COUNT`、`SAMPLES_DROPPED`、`ERROR`；具体位/复位值见 ADR-014。

- top half 0 次设备 MMIO，只 mask/ack/wake；FIFO 排空在线程化 BH（32 字/≤20 µs）。
- 电平 IRQ：驱动清源、写 `irq_ack`，再 `irq.eoi`/unmask。
- 健康测试 RCT/APT/stuck 失败锁存；只有 `SOFT_RESET` + 成功自检恢复。

## 3. 熵池与接口

- 全局 256-bit 池 + 每 CPU ChaCha20 DRBG；fast key erasure；reseed 1 MiB/10 min。
- `getrandom`、`/dev/random`、`/dev/urandom`、`obr.random`；未播种时 crypto 阻塞（nonblock `-EAGAIN`），不返回弱字节。
- `weak_boot_seed` 只用于 ASLR/canary/`AT_RANDOM`；ready 前阻塞 login/setuid/TLS。
- `entropy.mode=seeded` 只允许签名 debug 构建；生产拒绝 `testSeed`。

## 4. 规范来源

完整寄存器/健康阈值/验收见 `ADR-014` 与 `Hardware-Contract`。
