# ZerOS NAS Protocol（ZNP2）

> 文档路径：`Documents/Protocol/PhysicalHardware/Nas/ZNP2.md`
> 规范状态：**规范性（Normative）**
> 协议全名：ZerOS NAS Protocol
> 协议短名：`ZNP`
> 协议标识：`ZNP2`
> 参考实现（非规范）：ZerOS-PRO/Hardware/Nas/；迁移目标，不声明已交付。

## 1. 责任与范围

二进制文件、目录快照与持久化。声称兼容的实现必须同时符合本文、[共同契约](../Expansion/Wire.md)、下列登记及引用的布局。只读规范即可裁决，主机仅保证符合者；偏离即实现不符合，参考代码不能覆盖正文。定义均为必须，禁止即不得，可以表示可选。字段、标识、单位及大小写逐字固定。

## 2. 必选配置

固定头 id=ZNP2、endpoint、generation 及下列全部字段按 Wire 排列，不允许缺省、别名或扩展尾部。等值上下界为固定量，改值须换主标识；其余为可标定能力而非启动预分配量，须同时满足本页关系。只收区间内整数。

|字段|类型|下界|上界|单位|
|---|---|---:|---:|---|
|`fileBytes`|u64|1|18446744073709551615|B|
|`ioBytes`|u64|1|18446744073709551615|B|
|`pathBytes`|u64|1|18446744073709551615|B|
|`handles`|u64|1|18446744073709551615|句柄|
|`snapshots`|u64|1|18446744073709551615|快照|

## 3. 必选行为

[NPOperation 登记](./NPOperationRegistry.md) · [索引](./NPOperationIndex.md)。操作登记按 op 给出有序输入 → 结果；未列操作保留。

每个数据字节直接位于二进制向量，控制头不要求和正文相邻。ioBytes 是净数据量；传输必须另容纳所有参数和长度字。禁止 JSON、Base64、逐字节整数拼包或等大固定暂存窗。handle 在绑定内有效，打开后跟随对象而非路径。mode 至少一种读写；排他需创建，追加或截断需写；新文件权限 0600（八进制）。追加在对象上原子分配尾部并写入，offset 必须为零；其他偏移绝对，空洞读零。短写只提交所报前缀，不得把非空请求的零进展当成功。失败后的不确定提交依 Wire，不自动重发。重叠写由对象确定串行次序；显式有序访问按完成依赖。flush/close 覆盖此前已接受的该句柄请求；不阻塞无关文件。跨目录改名需对两个目录 syncdir。

绝对路径以 / 起，不含 NUL、空段、点段或尾斜线（根 / 除外），按 UTF-8 字节精确区分，1..pathBytes，权限和卷边界逐级检查。meta 是七字 (object,type,size,modified,mode,uid,gid)，type 1 文件/2 目录，目录 size=0，modified 为 Unix 有符号 ns，mode/permission 0..4095；uid、gid 是无符号标识。entries 重复 (meta,name:text)，name 是单一非空路径段。按名字的无符号字节字典序，冻结增删改前的一致视图，cursor 是已返回项数，next 是累计数，end 为 0/1；不足一项 SMALL，不得跳项。快照过期 STALE。目标非空目录、异类替换、移动到自身子树均拒绝。

stat64 与 write64 扩展超过 32 位的长度和偏移：stat64 给出 u64 size、i64 纳秒 modified 及完整 mode/uid/gid；write64 把 64 位偏移和写入字节放在同一请求中。statx 返回完整 12 位 mode（含 setuid、setgid、sticky）、稳定 dev/ino/nlink 与 generation，并携带安全上下文标签；同一对象的 ino 在改名后保持不变，删除后不复用，generation 随元数据变化递增。扩展属性名为带命名空间的 UTF-8 文本（user.*、trusted.*、security.*），值为任意字节，listxattr 以 NUL 分隔属性名；setxattr 与 removexattr 改变 generation，不存在的属性报 NOTFOUND。安全上下文与默认上下文由文件系统持久化并沿目录继承，显式重标与安全策略校验由内核执行，不能仅凭调用者有效 uid 放行。

## 4. 本协议不规定

不规定实现语言、内部分配算法、线程数或默认设备型号；不得将这些条件、模拟频率或未列公式当作符合性要求。

## 5. 不符合示例

1. 将 id 写作 znp2。
2. 用别名代替 fileBytes。
3. 接受 fileBytes=0 或负数。
4. 以全角字符替换 ASCII 标识。
5. 把 64 位偏移或返回长度截为 16/32 位。

## 6. 修订记录

2026-12-13：建立独立主标识；旧布局、编号、上限和隐式默认值均不继承。
2026-12-28：登记 stat64、write64 与 statx/xattr 操作（15..21），补充 12 位模式、稳定文件身份、安全上下文与扩展属性语义。
