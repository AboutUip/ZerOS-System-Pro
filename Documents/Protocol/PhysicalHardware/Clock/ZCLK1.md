# ZerOS Clock Protocol（ZCLK1）

> 文档路径：`Documents/Protocol/PhysicalHardware/Clock/ZCLK1.md`
> 规范状态：**规范性（Normative）**
> 协议全名：ZerOS Clock Protocol
> 协议短名：`ZCLK`
> 协议标识：`ZCLK1`

## 1. 范围

全局单调时钟、timer comparator、tickless/tick 模式、`clock_gettime`、`CLOCK_MONOTONIC`/`REALTIME`、utime/stime 记账。

## 2. 合同

- 每核 64-bit 单调计数器 + comparator；`timer.set/read/cancel`；向量 `0x11`。
- 默认 tickless；调试/确定性可用固定 tick（1 kHz）；生产不因 1 kHz 回退。
- 单核 timer、每 CPU timer/IPI、迁移单调；停止/继续保留原绝对 deadline。
- 记账在 context switch 提交；`RUSAGE_THREAD`/`SELF`/`CHILDREN` 字段按 ADR-007。
- 时间源/Hz/确定性 seed 进 `MachineSpec`；`clock:check` 验证生成值与运行时。

## 3. 规范来源

`ADR-006`、`ADR-001`、`ADR-007`。
