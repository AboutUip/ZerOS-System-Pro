# ZerOS Keyboard Protocol（ZKP2）

> 文档路径：`Documents/Protocol/PhysicalHardware/Keyboard/ZKP2.md`
> 规范状态：**规范性（Normative）**
> 协议全名：ZerOS Keyboard Protocol
> 协议短名：`ZKP`
> 协议标识：`ZKP2`
> 参考实现（非规范）：ZerOS-PRO/Hardware/Keyboard/；迁移目标，不声明已交付。

## 1. 责任与范围

键盘、组合输入与失步恢复。声称兼容的实现必须同时符合本文、[共同契约](../Expansion/Wire.md)、下列登记及引用的布局。只读规范即可裁决，主机仅保证符合者；偏离即实现不符合，参考代码不能覆盖正文。定义均为必须，禁止即不得，可以表示可选。字段、标识、单位及大小写逐字固定。

## 2. 必选配置

固定头 id=ZKP2、endpoint、generation 及下列全部字段按 Wire 排列，不允许缺省、别名或扩展尾部。等值上下界为固定量，改值须换主标识；其余为可标定能力而非启动预分配量，须同时满足本页关系。只收区间内整数。

|字段|类型|下界|上界|单位|
|---|---|---:|---:|---|
|`events`|u64|1|18446744073709551615|条|
|`textBytes`|u64|1|18446744073709551615|B|

## 3. 必选行为

[KPOperation 登记](./KPOperationRegistry.md) · [索引](./KPOperationIndex.md)。操作登记按 op 给出有序输入 → 结果；未列操作保留。

每条七字段 (sequence,time,seat,key,action,modifiers,text:text)，sequence 从 1 递增，time 为单调 ns，seat 为正输入席位号；key 为 USB HID Keyboard 页 usage 值 1..65535，未知或纯文本为 0。action=1 按下、2 松开、3 重复、4 组合预览、5 文本提交、6 清空组合。modifiers 低四位为 Shift、Control、Alt、Meta。只有 4、5 可带 UTF-8 文本，5 非空，最多 textBytes。pressed 是重复的 (seat,key)，按两者升序。事件按序交付，不合并按键或提交；队满先背压，不可恢复丢失必须回 OVERFLOW，并在 snapshot 前停止普通交付。文字失步显式报告，不从物理键猜回。输入就绪立即通知，不得等 GPU 或固定时间窗。

## 4. 本协议不规定

不规定实现语言、内部分配算法、线程数或默认设备型号；不得将这些条件、模拟频率或未列公式当作符合性要求。

## 5. 不符合示例

1. 将 id 写作 zkp2。
2. 用别名代替 events。
3. 接受 events=0 或负数。
4. 以全角字符替换 ASCII 标识。
5. 只保留最后一次按键且不报告丢失。

## 6. 修订记录

2026-12-13：建立独立主标识；旧布局、编号、上限和隐式默认值均不继承。
