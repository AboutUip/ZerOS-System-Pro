# ZerOS Physical Memory Manager（ZPMM2）

> 文档路径：`Documents/Protocol/PhysicalHardware/Memory/ZPMM2.md`
> 规范状态：**规范性（Normative）**
> 协议全名：ZerOS Physical Memory Manager
> 协议短名：`ZPMM`
> 协议标识：`ZPMM2`
> 参考实现（非规范）：ZerOS-PRO/Kernel/Mm/；迁移目标，不声明已交付。

## 1. 责任与范围

按需提交、分区分配与资源回收。声称兼容的实现必须同时符合本文、[共同契约](../Expansion/Wire.md)、下列登记及引用的布局。只读规范即可裁决，主机仅保证符合者；偏离即实现不符合，参考代码不能覆盖正文。定义均为必须，禁止即不得，可以表示可选。字段、标识、单位及大小写逐字固定。

## 2. 必选配置

固定头 id=ZPMM2、endpoint、generation 及下列全部字段按 Wire 排列，不允许缺省、别名或扩展尾部。等值上下界为固定量，改值须换主标识；其余为可标定能力而非启动预分配量，须同时满足本页关系。只收区间内整数。

|字段|类型|下界|上界|单位|
|---|---|---:|---:|---|
|`commitBytes`|u64|1|18446744073709551615|B|
|`pinnedBytes`|u64|1|18446744073709551615|B|
|`reserveBytes`|u64|1|18446744073709551615|B|
|`nodes`|u64|1|18446744073709551615|节点|

## 3. 必选行为

[PMMOperation 登记](./PMMOperationRegistry.md) · [索引](./PMMOperationIndex.md)。操作登记按 op 给出有序输入 → 结果；未列操作保留。

节点号 1..nodes，usage(0) 为全机。commitBytes 不超过 ZMP2.residentBytes，0 < reserveBytes < commitBytes，pinnedBytes ≤ commitBytes。普通提交只能用扣除监督保留后的预算；重复提交、共享页、重叠 pin 的物理占用只计一次，租约引用各计一次。offset、正 length 按页对齐，alloc 长度向上取整并检查溢出。以可用物理区间为准，不以颗粒数或全量页表数组限制寻址。元数据、页表、暂存与写时复制均入账。pin 先提交再取引用，失败整体回滚。匿名非零内容没有可恢复副本时不可 discard；有引用或脏数据返回 BUSY。压力下先收干净缓存再异步回写；无法满足回 RESOURCE，禁止无界重试或静默杀进程。

## 4. 本协议不规定

不规定实现语言、内部分配算法、线程数或默认设备型号；不得将这些条件、模拟频率或未列公式当作符合性要求。

## 5. 不符合示例

1. 将 id 写作 zpmm2。
2. 用别名代替 commitBytes。
3. 接受 commitBytes=0 或负数。
4. 以全角字符替换 ASCII 标识。
5. 为稀疏空间每一页预分配完整物理数据。

## 6. 修订记录

2026-12-13：建立独立主标识；旧布局、编号、上限和隐式默认值均不继承。
