# ZBIN 二进制容器

> 规范性（Normative） · [类型登记](./FormatRegistry.md) · [类型索引](./FormatIndex.md)

所有数小端；偏移及长度均为 B。唯一执行流是 [ZCP3](../PhysicalHardware/Cpu/ZCP3.md)，不识别旧映像、宿主原生逃逸或文本执行头。ZAP 源仅是汇编输入。头部 64 B：偏移 0 为 ASCII ZBIN，4 为 u16 formatVersion=1，6 为 u16 kind，8 起七个 u64 依次为 fileBytes、entry、directory、count、stackBytes、flags、reserved。fileBytes 等于实长；directory=64，count 为正；flags、reserved 为零。entry 是相对 CODE 开始的 B 偏移。可执行和驱动的栈为正 16 B 倍数，入口落在 CODE 内并按 16 对齐；其余种类两字段均零。

目录项 48 B，六字 (type,offset,fileSize,memorySize,alignment,rights)。[段登记](./SectionRegistry.md) · [索引](./SectionIndex.md)。按 type 严格升序，不重复；offset 不小于上段文件端点（第一段不小于目录尾），对齐为正二次幂，offset 为其倍数；间隙全零，末段结束恰为 fileBytes。所有段非空且 memorySize ≥ fileSize，只有 DATA 可零填扩展；除 DATA 外文件与内存等长。权限位同 Wire。拒绝未知版本、段、非零保留、越界及回绕。符号、重定位见 [目标文件](./LinkableObject.md)。仅归档可有 MEMBERS 且只含此段，其他类型必须有 CODE，允许 DATA、RO、STR、SYM、REL。单段逻辑长度与地址均为 u64，不依赖 JS Number 可精确范围。

装入使用未发布的新空间或事务性映射。为每个可映射段独立分配满足对齐和页保护的空间，校验取指、所有表范围、依赖、权限、实际总内存及栈；重定位后关闭写通道再发布可执行映射。禁止同时可写可执行、猜测数值是否地址、失败部分发布或切换到旧解码器。固件、内核、应用、AP、动态装入共用能力交集和拒绝判据；类型识别不等于允许执行。
