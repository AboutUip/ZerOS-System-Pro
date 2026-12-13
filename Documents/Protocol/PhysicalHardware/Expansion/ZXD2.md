# ZerOS Expansion Data Exchange Protocol（ZXD2）

> 文档路径：`Documents/Protocol/PhysicalHardware/Expansion/ZXD2.md`
> 规范状态：**规范性（Normative）**
> 协议全名：ZerOS Expansion Data Exchange Protocol
> 协议短名：`ZXD`
> 协议标识：`ZXD2`
> 参考实现（非规范）：ZerOS-PRO/Hardware/Motherboard/Slot/Expansion/；迁移目标，不声明已交付。

## 1. 责任与范围

统一二进制提交、完成与流控。声称兼容的实现必须同时符合本文、[共同契约](../Expansion/Wire.md)、下列登记及引用的布局。只读规范即可裁决，主机仅保证符合者；偏离即实现不符合，参考代码不能覆盖正文。定义均为必须，禁止即不得，可以表示可选。字段、标识、单位及大小写逐字固定。

## 2. 必选配置

固定头 id=ZXD2、endpoint、generation 及下列全部字段按 Wire 排列，不允许缺省、别名或扩展尾部。等值上下界为固定量，改值须换主标识；其余为可标定能力而非启动预分配量，须同时满足本页关系。只收区间内整数。

|字段|类型|下界|上界|单位|
|---|---|---:|---:|---|
|`transferBytes`|u64|1|18446744073709551615|B|
|`segments`|u64|1|18446744073709551615|段|
|`queues`|u64|1|18446744073709551615|队列|
|`depth`|u64|1|18446744073709551615|项|
|`flightBytes`|u64|1|18446744073709551615|B|

## 3. 必选行为

[XDOperation 登记](./XDOperationRegistry.md) · [索引](./XDOperationIndex.md)；[Status 登记](./StatusRegistry.md) · [索引](./StatusIndex.md)。操作登记按 op 给出有序输入 → 结果；未列操作保留。

本协议的 [二进制布局](./Wire.md) 同时约束全部设备和内核服务。每个端点还提供一个独立控制队列，ID=0，按本协议解释；数据队列 ID 从 1 起，只按绑定协议解释。控制队列保留独立的提交、完成与通知资源，满数据队列不得堵住撤销。控制队列不能以自身为等待或取消对象。

depth 是每数据队列未回收项数；flightBytes 是每端点在途输入和输出容量之和，含参数，不含信封、向量表。transferBytes 是每项每方向上限，segments 是每方向上限。已经接受的项不得因后续缩容失败。min 统计可收割项；多个消费者可竞争，唤醒不保证独占。barrier 只发往控制队列，用 object 指定目标数据队列，through 不超过目标队列最后接受的 tag，只等已经接受且 tag ≤ through 的项。独立操作允许乱序，依赖用完成后提交；禁止以延迟合批、轮询 sleep 或整机 busy 位代替通知。

## 4. 本协议不规定

不规定实现语言、内部分配算法、线程数或默认设备型号；不得将这些条件、模拟频率或未列公式当作符合性要求。

## 5. 不符合示例

1. 将 id 写作 zxd2。
2. 用别名代替 transferBytes。
3. 接受 transferBytes=0 或负数。
4. 以全角字符替换 ASCII 标识。
5. 用一把全局 busy 锁等待所有端点的网络应答。

## 6. 修订记录

2026-12-13：建立独立主标识；旧布局、编号、上限和隐式默认值均不继承。
