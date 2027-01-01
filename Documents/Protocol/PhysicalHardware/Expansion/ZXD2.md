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

端点知道具体失败原因时使用已登记的具体状态。`STALE` 用于先前有效的代次、快照或游标已失效，`BADHANDLE` 用于没有对应打开描述的请求。`RESOURCE` 表示一般分配或预算失败；介质已满、句柄表已满、请求自身超过上界分别使用 `NOSPACE`、`HANDLELIMIT` 和 `TOOBIG`。`INTERRUPTED` 不代表已撤销其他事务，也不允许重放可能已经提交的写。不可借更精确的状态泄露无权查看的对象。

## 4. 本协议不规定

不规定实现语言、内部分配算法、线程数或默认设备型号；不得将这些条件、模拟频率或未列公式当作符合性要求。

## 5. 不符合示例

1. 将 id 写作 zxd2。
2. 用别名代替 transferBytes。
3. 接受 transferBytes=0 或负数。
4. 以全角字符替换 ASCII 标识。
5. 用一把全局 busy 锁等待所有端点的网络应答。

## 6. 参考 BAR 窗（实现约定）

这一节只描述本轮参考实现使用的 BAR 内布局，不是 ZXD2 必备字段，也不改变第 2、3 节的队列语义。寄存器为 32 位小端；SQ/CQ/输入/结果都在 BAR 内，门铃写累计下标。

|字节偏移|名称|读写|含义|
|---:|---|---|---|
|`0x000`|MAGIC|只读|`0x3244585a`，小端字节 `Z X D 2`|
|`0x004`|ABI|只读|当前 `1`|
|`0x008`|ENDPOINT|只读|绑定的 endpoint|
|`0x00c`|GENERATION|只读|绑定的 generation|
|`0x010`|QUEUES|只读|数据队列数|
|`0x014`|DEPTH|只读|BAR 环深度|
|`0x018`|CAPS|只读|SQ/CQ/IRQ/异步能力位|
|`0x01c`|COMPLETED_LO|只读|累计完成数低 32 位|
|`0x020`|COMPLETED_HI|只读|累计完成数高 32 位|
|`0x024`|SQ_TAIL|读写|累计提交数；写即门铃，旧值幂等，跨过 `+1` 为 INVALID|
|`0x028`|CQ_HEAD|读写|累计回收数；写后 CQ 空则拉低完成线|
|`0x02c`|CQ_TAIL|只读|累计完成数|
|`0x030`|IRQ_STATUS|读写|未回收完成数；写 1 清完成线|
|`0x034`|IRQ_MASK|读写|bit0 置 1 屏蔽完成线|
|`0x038`|ERROR|读写|最近错误；写 0 清除|
|`0x03c`|STATUS|只读|最近一次 CQ 状态|
|`0x040`|SQ_BASE|只读|`0x1000`|
|`0x044`|CQ_BASE|只读|`0x2000`|
|`0x048`|RESULT_BASE|只读|`0x3000`|
|`0x04c`|INPUT_BASE|只读|`0x3a00`（共享输入窗）|
|`0x050`|LEASE_STATE|只读|0 无租约，1 租约活动（IOMMU 域已绑定并映射 bulk 页）|
|`0x054`|LEASE_ACQUIRE|只写|写 1 申请 IOMMU 域/IOVA 并映射 8 个 bulk 页|
|`0x058`|LEASE_RELEASE|只写|写 1 失效、释放页表并解绑域|
|`0x05c`|LEASE_IOVA_LO|只读|租约 IOVA 低 32 位|
|`0x060`|LEASE_IOVA_HI|只读|租约 IOVA 高 32 位|
|`0x064`|LEASE_BYTES|只读|`32768`|
|`0x068`|REGION_COUNT|只读|ZBAR2 参考区域数，当前 `1`|
|`0x06c`|REGION_SIZE|只读|区域 0 字节数 `65536`|
|`0x070`|REGION_RIGHTS|只读|区域 0 权限位：1 读、2 写、4 ring（`7`）|
|`0x074`|REGION_WIDTHS|只读|区域 0 宽度位：支持 4 B 与 8 B（位 2|位 3，值 `12`）|
|`0x078`|BIG_STATE|只读|512 MiB 大租约是否已建立（1 已映射）|
|`0x07c`|BIG_IOVA_LO|只读|512 MiB 大租约 IOVA 低 32 位|
|`0x080`|BIG_IOVA_HI|只读|512 MiB 大租约 IOVA 高 32 位|
|`0x084`|BIG_BYTES|只读|`536870912`|
|`0x088`|BIG_HEAD_LO|只读|大租约首 8 字节低 32 位|
|`0x08c`|BIG_TAIL_LO|只读|大租约末 8 字节低 32 位|
|`0x090`|BIG_PA_LO|只读|大租约物理基址低 32 位（参考值 `0x20000000`，基址 `0x120000000` 即 4.5 GiB）|
|`0x094`|BIG_PA_HI|只读|大租约物理基址高 32 位（参考值 `1`）|
|`0x0100`|队列寄存器表|读写|9 个队列（0..8）每项 0x28：+0x00 SQ_TAIL、+0x04 CQ_HEAD、+0x08 CQ_TAIL、+0x0c IRQ_STATUS、+0x10 SQ_BASE、+0x14 CQ_BASE、+0x18 RESULT_BASE、+0x1c INPUT_BASE、+0x20 CREDITS|
|`0x1000`|SQ 环区|读写|队列 q 基址 `0x1000+q*0x180`，每项 96 B、深度 4|
|`0x3a00`|输入窗|读写|共享最多 512 B，SQ 的 `inPtr` 指向这里|
|`0x2000`|CQ 环区|读写|队列 q 基址 `0x2000+q*0x100`，每项 64 B、深度 4|
|`0x3000`|结果窗|读写|队列 q 基址 `0x3000+q*0x100`，每槽 64 B、深度 4|
|`0x4000`|BULK 窗|只读|32 KiB IOMMU 租约数据窗，仅在租约活动时可经 MMIO 读取|

每队列独立 SQ/CQ/结果环（深度 `DEPTH=4`，信用为 `DEPTH-(SQ_TAIL-CQ_HEAD)`）；`SQ_TAIL` 写只发布该队列累计下标并检查信用，`CQ_HEAD`/`IRQ_STATUS` 回收该队列完成。设备在 MemoryLink 事务之外异步消费 SQ、写该队列 CQ，并按队列使用独立电平完成线：队列 q 用 IRQ 线 `22+q`（q=0..8，线 22..30）。内核中断入口从 `line=22+q` 直接定位队列 q，读该队列 CQ、写 `CQ_HEAD`/`IRQ_STATUS` 清源后对该线 EOI。全局 `SQ_TAIL/CQ_HEAD/CQ_TAIL/IRQ_STATUS` 保留为队列 0 别名/聚合读数。参考区域 0 的 `REGION_*` 给出 ZBAR2 `region` 查询结果，普通 32/64 位寄存器读写与各队列 `SQ_TAIL` 写（ring）即对应的 `read/write/ring` 操作；该参考窗不等于 ZBAR2 的第一个 32 B 区域，ZBAR2 的 `region/read/write/ring` 仍按 [ZBAR2](../Bus/ZBAR2.md) 单独裁决。

BULK 窗接入真实 IOMMU 域：`LEASE_ACQUIRE` 绑定域、分配 IOVA，并把 8 个 4 KiB bulk 页以 `Both` 权限映射；数据队列 1..8 的 SQ 设 `outPtr=1`、`outCount<=32768` 时为 bulk 模式，结果不截断到 64 B，而是经 `translate`/`lookup` 写入 bulk 页，CQ 的 `used` 是实际结果长度。`outCount>32768`（至多 512 MiB）或结果超过 32 KiB 时写入同一 IOMMU 域的 512 MiB 大租约，完成后由首/尾 4 字节更新 `BIG_HEAD_LO`/`BIG_TAIL_LO`，CQ 的 `used` 仍为实际结果长度。`LEASE_RELEASE` 失效并释放页表、解绑域；租约不活动时 bulk MMIO 读返回故障。

512 MiB 单请求参考操作：数据队列 1..8 的 op 15（`lease-fill`）输入是 8 字节模式字（低 8 位为填充字节），设备在同一 IOMMU 域中分配并映射 131072 个 4 KiB 页（512 MiB，PA 基址 `0x120000000` 位于 4 GiB 以上，末页到 5 GiB），通过 lookup 一次填充整块并回读首/尾 8 字节校验，单条 CQ 返回 `used=536870912`，`BIG_STATE/BIG_BYTES/BIG_HEAD_LO/BIG_TAIL_LO/BIG_PA_LO/BIG_PA_HI` 给出结果。该 op 15 是参考扩展，不改变 ZNP2 NAS op 编号。

512 MiB 真实 NAS 文件单请求：数据队列 1 对实际文件（如 `/tmp/big512.bin`）先 `open`，再以 op 2 `read`、`outPtr=1`、`outCount=536870912` 提交一次请求；单个远端完成载荷为 64 B CQ 头加 512 MiB 结果（帧载荷上界因此为 `536870912+64`），设备按 IOMMU lookup 一次写入 512 MiB 大租约并用首/尾 4 字节更新 `BIG_HEAD_LO`/`BIG_TAIL_LO`。无头 E2E 在客机核对首字 `0x12345678`、尾字 `0x9ABCDEF0` 与 `used=536870912`。

参考实现中数据队列 1..8 接 NAS 的 `stat`（6）、`open`（1）、`read`（2）、`write`（3）、`flush`（4）、`close`（5）、`list`（7）、`release`（8）、`mkdir`（9）、`remove`（10）、`rename`（11）、`meta`（12）、`resize`（13）、`syncdir`（14）：SQ 的 `inPtr` 指向输入窗内字节区间、`inCount` 是字节数、`outCount` 是输出容量（0..64，结果槽 64 B）。各操作输入/结果：
- `stat`：输入路径字节，结果 6 个 u64 小端：`kind`、`size`、`mtimeNs`、`mode`、`uid`、`gid`。
- `open`：输入 u64 mode（0..3）+ 路径字节，结果 u64 handle。
- `read`：输入 u64 handle、u64 offset、u64 length，结果实际读出的字节；容量小于 length 返回 SMALL detail=length。
- `write`：输入 u64 handle、u64 offset + 数据字节，结果 u64 写入数。
- `flush`：输入 u64 handle，结果空；`close`：输入 u64 handle，结果空。
- `list`（7）：输入 u64 snapshot、u64 cursor、u64 limit（字节预算）+ 路径字节，结果 24 B 头（snapshot/next/end 各 u64）+ 条目字节；容量不足返回 SMALL detail=总长。`release`（8）：输入 u64 snapshot，结果空。
- `mkdir`（9）、`remove`（10）、`syncdir`（14）：输入路径字节，结果空。
- `rename`（11）：输入 u64 fromLen + from 路径字节 + to 路径字节，结果空。
- `meta`（12）：输入 u64 mode、u64 uid、u64 gid、u64 modifiedMs + 路径字节，结果空；modifiedMs>0 时同时更新时间。
- `resize`（13）：输入 u64 handle、u64 length，结果空。
其它队列或未登记操作返回 UNSUPPORTED。

## 7. 修订记录

2026-12-13：建立独立主标识；旧布局、编号、上限和隐式默认值均不继承。
