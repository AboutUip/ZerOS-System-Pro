# ZBIN 可链接目标

kind=4，仅链接器读取。[容器](./ExecutableImage.md) 的 STR 为拼接的 u64 长度及非空严格 UTF-8 名字（无 NUL）；name 偏移从 STR 首字节指向长度字。SYM 必须伴随 STR，每条六字 (name,section,offset,size,binding,module)，零基索引。binding 0 本地、1 导出、2 导入。定义指 CODE、RO 或 DATA 段内完整范围，size 正，module=0。导入的 section、offset、size 为零，module 为 STR 中模块名偏移加一，零仅供静态未解析项。代码符号起点及长度为 16 B 倍数。禁止重复导出、未解析强符号、截断表和导入循环。

REL 必须伴随 SYM，每条五字 (section,offset,symbol,kind,addend)，addend 为 i64。补丁宽 8 B，按 8 对齐、不可交叠，目标为 CODE 的 I 字段或 DATA、RO；按段号与偏移升序。kind=1 写符号地址加 addend，kind=2 再减补丁末端地址写有符号相对值。按数学整数算后检验 u64/i64，溢出拒绝。链接时先按输入顺序、各自对齐合并同类段并平移符号和补丁；装入时以实际地址解析剩余记录。不得因常数值较大而重定位。
