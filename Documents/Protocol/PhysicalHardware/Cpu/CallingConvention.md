# 执行、陷入与调用约定

> 所属协议：ZerOS CPU Protocol（ZCP3） / ZerOS Kernel ABI（ZKABI2）

## 取指

每条 16 B，起址 16 B 对齐。字节 0..1 为小端 u16 操作码，2..5 依次为 D、A、B、C 的 u8 寄存器号，6 为 W，7 保留零；8..15 为小端 I。汇编按操作码名及 D,A,B,C,W,I 顺序给字段，未用字段必须零，寄存器写 r0..r63。W 仅用于 load/store，值 1、2、4、8。地址位移与相对跳转 I 为 i64，其他 I 为 u64。指令表 [登记](./InstructionRegistry.md) 和 [索引](./InstructionIndex.md)。0000 开头且其余全零是 nop。示例 const r1,0,0,0,0,42 为 01 00 01 00 00 00 00 00 2A 00 00 00 00 00 00 00。

全部通用寄存器 64 位且可写。A/B/C 读旧值，D 最后提交。默认 PC 加 16，取指与控制流目标必须在已授权可执行区，错误先于修改链接寄存器。布尔结果 0/1，整数值运算模 2^64，地址运算绝不回绕。普通 load/store 小端，可非对齐，检查整个宽度；原子须 8 B 对齐，所有原子和 fence 全机顺序一致。既有浮点指令 fadd/fsub/fmul/fdiv/flt/itof/ftoi 使用 IEEE 754 binary64，最近偶数舍入，保留次正规数，NaN 结果规范为 0x7ff8000000000000。扩展指令 f32op 提供真正的 binary32，f128op 提供真正的 binary128；binary128 以相邻寄存器对或连续 16 B 内存槽（低字在前）传递，详见 [ZCP3](./ZCP3.md#31-浮点扩展指令f32op--f128op)。零除陷入仅适用于整数。禁止未分配操作码、字段或寄存器号。

## 函数与进程

r0 返回值，r1..r8 为前八个字参数，其余在入口栈顶起每字一个；r9..r31 易失，r32..r60 被调者保存，r61 线程本地基址，r62 返回 PC，r63 向下生长的栈顶，调用边界 16 B 对齐。call 通常以 r62 为 D，返回用 jump r62+0。聚合体按引用，超一字返回由调用方在首参提供结果地址。无红区。进程入口 r1 指五字 (argc,argv,envc,env,kernelBinding)，两数组分别为 (address,bytes) 对，不含终止符；线程入口 r1 由创建者给定。初始栈按有效预算预留并映射、顶端对齐，下界设不可写保护区。除栈、入口参数外寄存器清零，r61 在运行库建立后设置；入口必须显式退出。固件首参见 [交接](../PluggableVirtualHardware/ZVHP2.md)。

## 上下文

state 与 trap frame 均为 74 个字：r0..r63、pc、mode、space、epoch、reason、detail、resumePC、continuation、context、stackTop。mode=0 用户/1 监督；epoch 为空间代。reason 0 表示正常，非零按 [状态](../Expansion/StatusRegistry.md)；svc 用 0 且 detail 为 SQ 指针，异步中断 reason=0 且 detail 为向量号，区分方式见下。同步故障 detail 为首错地址，不能定位为零；resumePC 指故障指令，svc 指下一条，中断指下一条尚未退役的指令。continuation 为受保护的可迁移操作引用，零为无；包含剩余区间、方向、已发布前缀及租约，不能仅保存寄存器。restore 必须核验上下文、代、权限、入口、栈与未消费的续体；不可跨主体重放。

trapset 只登记本核监督入口和 16 B 对齐栈顶，不切换执行。陷入时向下压入 592 B 帧，进入监督态，r1 指帧，r2 为 1 服务、2 故障、3 中断，下一层栈顶移到帧首。无入口或栈耗尽则停核并报告故障，不在损坏栈递归。trapret 核验后恢复至 resumePC 并弹栈；监督态服务完成前将 D 对应帧槽设成 CQ 状态。svc 的 SQ 目标为当前内核绑定，reply 为可写 CQ；异步系统服务入口按同一 ABI 校验和执行。仅 trapset、trapret 和监督权操作对用户禁止。

普通算术除零及非法字段为 INVALID，未知指令 UNSUPPORTED，权限错误 DENIED，缺页或对齐错误 FAULT，数值越界 OVERFLOW。先取指，再解码，再查当前权限，最后按操作数次序验证地址和范围。陷入时 pc 始终是未完成指令地址；save 在两条指令间令 pc 与 resumePC 均指下一条。上下文初建为停止态，用户模式，pc 为映像入口；根交接的首个固件和被其显式 start 的内核是监督模式，普通 resume 不得提升模式。
