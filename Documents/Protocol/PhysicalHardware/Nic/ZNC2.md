# ZerOS NIC Protocol（ZNC2）

> 文档路径：`Documents/Protocol/PhysicalHardware/Nic/ZNC2.md`
> 规范状态：**规范性（Normative）**
> 协议全名：ZerOS NIC Protocol
> 协议短名：`ZNC`
> 协议标识：`ZNC2`
> 参考实现（非规范）：ZerOS-PRO/Hardware/Nic/；迁移目标，不声明已交付。

## 1. 责任与范围

内链批传、外链帧与收发队列。声称兼容的实现必须同时符合本文、[共同契约](../Expansion/Wire.md)、下列登记及引用的布局。只读规范即可裁决，主机仅保证符合者；偏离即实现不符合，参考代码不能覆盖正文。定义均为必须，禁止即不得，可以表示可选。字段、标识、单位及大小写逐字固定。

## 2. 必选配置

固定头 id=ZNC2、endpoint、generation 及下列全部字段按 Wire 排列，不允许缺省、别名或扩展尾部。等值上下界为固定量，改值须换主标识；其余为可标定能力而非启动预分配量，须同时满足本页关系。只收区间内整数。

|字段|类型|下界|上界|单位|
|---|---|---:|---:|---|
|`frameBytes`|u64|1|18446744073709551615|B|
|`batchBytes`|u64|1|18446744073709551615|B|
|`packets`|u64|1|18446744073709551615|帧|
|`rxQueues`|u64|1|18446744073709551615|队列|
|`txQueues`|u64|1|18446744073709551615|队列|

## 3. 必选行为

[NCOperation 登记](./NCOperationRegistry.md) · [索引](./NCOperationIndex.md)。操作登记按 op 给出有序输入 → 结果；未列操作保留。

batch 内重复 (size,frame[size])，size 为 u64，无填充；总字节含长度 ≤ batchBytes，帧数 1..packets。外链 frame 是从目的 MAC 到载荷末尾的以太帧，不含前导、FCS；至少 14 B，内部链路可传双方宣告的 1..frameBytes 原始字节帧。mtu 是当前净载荷 B，不能超过帧上限扣头。收发队列按绑定方向各自编号；同流有序，不同流可并行。发送预检全批，队满无进展 AGAIN；接收第一帧放不下返回 SMALL 并保留。过载丢帧必须计数。断链唤醒，回 LOST。

队列操作以编号 1 起：`tx`、`rx`、`stats` 等价于编号 1 的队列；`txQueue`、`rxQueue`、`statsQueue` 的第一个输入分别是队列号，必须落在该方向 1..txQueues / 1..rxQueues 内，越界返回 INVALID。`txQueue`（op=5）布局为 `queue, batch:bytes`，共 24 B 头加批字节，语义与 `tx` 相同。`rxQueue`（op=6）布局为 `queue, limit [waitMs]`，长度 24 B 或 32 B，语义与 `rx` 相同。`statsQueue`（op=7）布局为 `queue`，长度 16 B，结果四字同 `stats`：`txFrames`/`rxFrames` 为该队列号对应的发送接收计数，`dropped`/`backlog` 为该接收队列的丢帧与待收帧数；发送方向队列查询的 `dropped`/`backlog` 为 0。不同队列的阻塞等待互不占满同一端口的其它队列，同流始终映射到同一接收队列并保持顺序。

虚拟链路端到端二进制，不为内链套外网分段或逐包同步 ACK。外网驱动在客机中遵守实际路径 MTU、对端通告窗口、拥塞及协议语义；分段与 ACK 不是应用块长，禁止每段主动停等。设备只搬帧，不代理应用层协议。参考以太网端口宣告 `mtu = frameBytes - 14`；客机协议栈按实际路径 MTU 分段（IPv4/TCP 默认净载荷上限 1460 B，并与对端 MSS 取小），不得把 1460/1500 等外链分段尺寸写进 `frameBytes`、批次或内部收发 API 的上限。

`rx` 请求可为 16 B（仅 `limit`，非阻塞）或 24 B（末尾追加 u64 `waitMs`）；`rxQueue` 对应为 24 B（`queue,limit`，非阻塞）或 32 B（末尾追加 u64 `waitMs`）。`waitMs=0` 与非阻塞等价；大于 0 时服务端最多等待该毫秒数，期间有帧入队立即返回 OK batch，超时无帧返回 AGAIN。等待不改变队列顺序与 SMALL 语义；服务端可将单次等待上限钳制到实现上限（参考实现为 60000 ms），阻塞等待仅占用当前会话，不阻塞其他端口收发。

## 4. 本协议不规定

不规定实现语言、内部分配算法、线程数或默认设备型号；不得将这些条件、模拟频率或未列公式当作符合性要求。

## 5. 不符合示例

1. 将 id 写作 znc2。
2. 用别名代替 frameBytes。
3. 接受 frameBytes=0 或负数。
4. 以全角字符替换 ASCII 标识。
5. 把 1460 B 当作内部传输或系统服务上限。

## 6. 修订记录

2026-12-13：建立独立主标识；旧布局、编号、上限和隐式默认值均不继承。

2026-12-18：`rx` 允许 24 B 请求在 `limit` 后追加可选 u64 `waitMs` 事件等待；16 B 请求保持非阻塞语义。

2026-12-18：登记队列操作 `txQueue`(5)、`rxQueue`(6)、`statsQueue`(7)；补齐每队列计数/丢帧/积压与阻塞等待、同流有序及外链真实 MTU 约束；`tx/rx/stats` 保持队列 1 的等价语义。
