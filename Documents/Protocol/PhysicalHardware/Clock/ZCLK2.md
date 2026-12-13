# ZerOS Clock Protocol（ZCLK2）

> 文档路径：`Documents/Protocol/PhysicalHardware/Clock/ZCLK2.md`
> 规范状态：**规范性（Normative）**
> 协议全名：ZerOS Clock Protocol
> 协议短名：`ZCLK`
> 协议标识：`ZCLK2`
> 参考实现（非规范）：ZerOS-PRO/Hardware/Clock/Config/；迁移目标，不声明已交付。

## 1. 责任与范围

绝对期限、事件计时与记账。声称兼容的实现必须同时符合本文、[共同契约](../Expansion/Wire.md)、下列登记及引用的布局。只读规范即可裁决，主机仅保证符合者；偏离即实现不符合，参考代码不能覆盖正文。定义均为必须，禁止即不得，可以表示可选。字段、标识、单位及大小写逐字固定。

## 2. 必选配置

固定头 id=ZCLK2、endpoint、generation 及下列全部字段按 Wire 排列，不允许缺省、别名或扩展尾部。等值上下界为固定量，改值须换主标识；其余为可标定能力而非启动预分配量，须同时满足本页关系。只收区间内整数。

|字段|类型|下界|上界|单位|
|---|---|---:|---:|---|
|`resolutionNs`|u64|1|18446744073709551615|ns|
|`timers`|u64|1|18446744073709551615|定时器|

## 3. 必选行为

[CLKOperation 登记](./CLKOperationRegistry.md) · [索引](./CLKOperationIndex.md)。操作登记按 op 给出有序输入 → 结果；未列操作保留。

全核共享单调纪元，启动为零，wall 的调整不得影响 mono。分辨率为最小可辨增量，禁止把它当作固定 tick；at 已到立即就绪。周期按初始 at 加 k×period 计算，合并 missed 次数，await 消耗未领次数，单次已领回 STALE；drop 的挂起等待回 CANCELLED。禁止按标称频率补睡或等满未用预算。暂停时 mono 计入宿主经过时间，恢复先兑现到期事件。

## 4. 本协议不规定

不规定实现语言、内部分配算法、线程数或默认设备型号；不得将这些条件、模拟频率或未列公式当作符合性要求。

## 5. 不符合示例

1. 将 id 写作 zclk2。
2. 用别名代替 resolutionNs。
3. 接受 resolutionNs=0 或负数。
4. 以全角字符替换 ASCII 标识。
5. 应答已就绪仍睡到超时。

## 6. 修订记录

2026-12-13：建立独立主标识；旧布局、编号、上限和隐式默认值均不继承。
