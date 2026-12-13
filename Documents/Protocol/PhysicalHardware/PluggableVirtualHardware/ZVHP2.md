# ZerOS Virtual Hardware Pluggable Protocol（ZVHP2）

> 文档路径：`Documents/Protocol/PhysicalHardware/PluggableVirtualHardware/ZVHP2.md`
> 规范状态：**规范性（Normative）**
> 协议全名：ZerOS Virtual Hardware Pluggable Protocol
> 协议短名：`ZVHP`
> 协议标识：`ZVHP2`
> 参考实现（非规范）：ZerOS-PRO/Hardware/Motherboard/Slot/；迁移目标，不声明已交付。

## 1. 责任与范围

整机拓扑、能力发现与引导交接。声称兼容的实现必须同时符合本文、[共同契约](../Expansion/Wire.md)、下列登记及引用的布局。只读规范即可裁决，主机仅保证符合者；偏离即实现不符合，参考代码不能覆盖正文。定义均为必须，禁止即不得，可以表示可选。字段、标识、单位及大小写逐字固定。

## 2. 必选配置

固定头 id=ZVHP2、endpoint、generation 及下列全部字段按 Wire 排列，不允许缺省、别名或扩展尾部。等值上下界为固定量，改值须换主标识；其余为可标定能力而非启动预分配量，须同时满足本页关系。只收区间内整数。

|字段|类型|下界|上界|单位|
|---|---|---:|---:|---|
|`endpoints`|u64|1|18446744073709551615|端点|
|`spaces`|u64|1|18446744073709551615|地址空间|
|`contexts`|u64|1|18446744073709551615|上下文|
|`imageBytes`|u64|1|18446744073709551615|B|

## 3. 必选行为

[VHPOperation 登记](./VHPOperationRegistry.md) · [索引](./VHPOperationIndex.md)。操作登记按 op 给出有序输入 → 结果；未列操作保留。

上电提供一个已绑定根对象 1；其配置与传输配置在交接前可读。完整系统必须至少有登记表每种协议一个端点，ZCP3 的队列仅作发现与控制，指令直接取指；ZKABI2 是逻辑服务。端点 ID 全机唯一。enumerate 首次 epoch=0，后续照回传；变更返回 STALE。entries 是重复的 (endpoint,generation,id:text)，按 ID 数值升序，next=已扫项数，等于 total 结束；空间不足一项回 SMALL。describe 给出 Wire 的配置串。只有具备管理权者能绑定、撤销或启动；撤销不得使别的端点失效。

根提供固件、内核两个 ZBIN executable。固件为首个监督上下文；交接块为连续八个字：根句柄、拓扑代、内核映像只读地址、映像字节数、RAM 区间表地址、区间数、启动显示句柄、启动输入句柄。区间条目 (base,bytes,use)，use 0 空闲、1 保留、2 设备，按物理地址递增且不交叠；首个空间恒等映射已声明 RAM，保留区覆盖交接与映像，设备段不视为 RAM。初始 r1 指交接块，栈见调用约定。固件验证并装入内核，start 指令入口必须是该映像入口；内核确认接管后固件停止绘制。错误使用已发布尺寸和可打印 ASCII，禁止在错误帧上继续覆盖。不得对 AP、库、内核和应用使用不同的隐藏映像长度。

## 4. 本协议不规定

不规定实现语言、内部分配算法、线程数或默认设备型号；不得将这些条件、模拟频率或未列公式当作符合性要求。

## 5. 不符合示例

1. 将 id 写作 zvhp2。
2. 用别名代替 endpoints。
3. 接受 endpoints=0 或负数。
4. 以全角字符替换 ASCII 标识。
5. 装载器宣布可装入而另一核心以私有长度常数拒绝。

## 6. 修订记录

2026-12-13：建立独立主标识；旧布局、编号、上限和隐式默认值均不继承。
