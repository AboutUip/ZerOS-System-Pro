# ZerOS Pointer Protocol（ZPP2）

> 文档路径：`Documents/Protocol/PhysicalHardware/Pointer/ZPP2.md`
> 规范状态：**规范性（Normative）**
> 协议全名：ZerOS Pointer Protocol
> 协议短名：`ZPP`
> 协议标识：`ZPP2`
> 参考实现（非规范）：ZerOS-PRO/Hardware/Pointer/；迁移目标，不声明已交付。

## 1. 责任与范围

指针采样、相对位移与滚轮。声称兼容的实现必须同时符合本文、[共同契约](../Expansion/Wire.md)、下列登记及引用的布局。只读规范即可裁决，主机仅保证符合者；偏离即实现不符合，参考代码不能覆盖正文。定义均为必须，禁止即不得，可以表示可选。字段、标识、单位及大小写逐字固定。

## 2. 必选配置

固定头 id=ZPP2、endpoint、generation 及下列全部字段按 Wire 排列，不允许缺省、别名或扩展尾部。等值上下界为固定量，改值须换主标识；其余为可标定能力而非启动预分配量，须同时满足本页关系。只收区间内整数。

|字段|类型|下界|上界|单位|
|---|---|---:|---:|---|
|`events`|u64|1|18446744073709551615|条|
|`pointers`|u64|1|18446744073709551615|指针|

## 3. 必选行为

[PPOperation 登记](./PPOperationRegistry.md) · [索引](./PPOperationIndex.md)。操作登记按 op 给出有序输入 → 结果；未列操作保留。

事件与 active 每项固定 12 字 (sequence,time,pointer,output,epoch,x,y,dx,dy,wheelX,wheelY,buttons)。sequence 从 1 递增，time 单调 ns，pointer 从 1 起；output、epoch 同显示，坐标及增量为有符号 64 位，单位 1/256 逻辑像素，左上原点，向右下为正。buttons 每位一个按键，低三位左、右、中。只可合并同指针、同屏同代同键且连续的移动；保留末坐标，增量精确相加，不可溢出，合并后再分配序号。按键变化不得合并，屏代变化重新定位。队满按键盘失步规则处理。

## 4. 本协议不规定

不规定实现语言、内部分配算法、线程数或默认设备型号；不得将这些条件、模拟频率或未列公式当作符合性要求。

## 5. 不符合示例

1. 将 id 写作 zpp2。
2. 用别名代替 events。
3. 接受 events=0 或负数。
4. 以全角字符替换 ASCII 标识。
5. 固定用 16 位坐标截断大画布。

## 6. 修订记录

2026-12-13：建立独立主标识；旧布局、编号、上限和隐式默认值均不继承。
