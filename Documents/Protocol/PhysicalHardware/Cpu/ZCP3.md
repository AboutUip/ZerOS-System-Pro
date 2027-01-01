# ZerOS CPU Protocol（ZCP3）

> 文档路径：`Documents/Protocol/PhysicalHardware/Cpu/ZCP3.md`
> 规范状态：**规范性（Normative）**
> 协议全名：ZerOS CPU Protocol
> 协议短名：`ZCP`
> 协议标识：`ZCP3`
> 参考实现（非规范）：ZerOS-PRO/Hardware/Cpu/；迁移目标，不声明已交付。

## 1. 责任与范围

ZAP 统一指令、上下文与异步执行。声称兼容的实现必须同时符合本文、[共同契约](../Expansion/Wire.md)、下列登记及引用的布局。只读规范即可裁决，主机仅保证符合者；偏离即实现不符合，参考代码不能覆盖正文。定义均为必须，禁止即不得，可以表示可选。字段、标识、单位及大小写逐字固定。

## 2. 必选配置

固定头 id=ZCP3、endpoint、generation 及下列全部字段按 Wire 排列，不允许缺省、别名或扩展尾部。等值上下界为固定量，改值须换主标识；其余为可标定能力而非启动预分配量，须同时满足本页关系。只收区间内整数。

|字段|类型|下界|上界|单位|
|---|---|---:|---:|---|
|`cores`|u64|1|18446744073709551615|核|
|`contexts`|u64|1|18446744073709551615|上下文|
|`blockBytes`|u64|1|18446744073709551615|B|
|`vectors`|u64|1|18446744073709551615|段|
|`imageBytes`|u64|1|18446744073709551615|B|

## 3. 必选行为

[CPOperation 登记](./CPOperationRegistry.md) · [索引](./CPOperationIndex.md)；[Instruction 登记](./InstructionRegistry.md) · [索引](./InstructionIndex.md)。操作登记按 op 给出有序输入 → 结果；未列操作保留。

唯一可执行语义是字节寻址的 ZAP；解释、JIT、宿主批量原语只能是等价后端。必须实现 [取指与调用](./CallingConvention.md)、[指令登记](./InstructionRegistry.md)、[索引](./InstructionIndex.md) 及 [块语义](./Blocks.md)。通用指令对任意获授权客程序开放；禁止为某个程序名、编译器或内核函数保留隐藏语义。管理操作仅监督态；核号 0..cores−1，上下文数与核心数独立。上下文只在一核运行，迁移携带整个执行状态，不复制整份 RAM。

### 3.1 浮点扩展指令（f32op / f128op）

`f32op`（操作码 54，使用 D、A、B、I；C、W 必须为零）执行 IEEE 754 binary32 运算。寄存器约定：A、B、D 的 binary32 位型位于低 32 位，高 32 位为零；运算结果按最近偶数舍入并保留次正规数，NaN 规范为 `0x7fc00000`，符号零按 IEEE 754 规则保留。I 子操作依次为：0 加、1 减、2 乘、3 除、4 相等（有序，NaN 为 0）、5 小于（有序，NaN 为 0）、6 小于等于（有序，NaN 为 0）、7 有符号 64 位整数转 binary32（B 忽略）、8 无符号 64 位整数转 binary32（B 忽略）、9 binary32 向零取整转有符号 64 位整数（NaN/非有限 INVALID，越界 OVERFLOW）、10 binary32 向零取整转无符号 64 位整数（NaN/非有限 INVALID，负数或越界 OVERFLOW）、11 binary64 转 binary32（A 为 binary64 位型）、12 binary32 转 binary64。浮点除零按 IEEE 754 得 INF 或 NaN，不陷入。

`f128op`（操作码 55，使用 D、A、B、I；C、W 必须为零）执行 IEEE 754 binary128 运算。128 位值占用两个连续 64 位寄存器：基址 N 的低 64 位（位 0..63）在 rN，高 64 位（位 64..127）在 rN+1；N 必须不超过 62，否则 INVALID。内存与栈槽同样按低字在前、高字在后保存 16 字节。运算按最近偶数舍入、保留次正规数，NaN 规范为 `0x7fff8000000000000000000000000000`，符号零按 IEEE 754 规则保留。I 子操作为：0 加、1 减、2 乘、3 除、4 相等（有序，NaN 为 0）、5 小于（有序，NaN 为 0）、6 小于等于（有序，NaN 为 0）、7 有符号 64 位整数转 binary128、8 无符号 64 位整数转 binary128、9 binary128 向零取整转有符号 64 位整数（NaN/非有限 INVALID，越界 OVERFLOW）、10 binary128 向零取整转无符号 64 位整数（NaN/非有限 INVALID，负数或越界 OVERFLOW）、11 binary64 转 binary128、12 binary128 转 binary64、13 binary32 转 binary128、14 binary128 转 binary32。算术子操作读取 A、B 两个寄存器对并写 D 寄存器对；4..6 比较子操作在 D 对低位写入 0/1 并把高位置零；转换子操作中 7、8、11、13 只读 A 对低位的源位型并写 D 对，9、10、12、14 读 A 对并把标量结果写 D 对低位、高位清零；一元子操作的 B 字段规范写零并被忽略。binary128 与 binary32 的互转按目标格式最近偶数舍入，整数转换按向零截断并校验目标表示范围。

blockBytes 为每条块指令处理的逻辑源或目标净字节上限（取较大），vectors 为单表项数；内部段数不改变外部成功语义。先做区间与映射代检查，再提交；能在调度期限内完成的连续搬运必须整块直达。超长操作仅在需要响应抢占时保存进度，在下一次运行恢复；未完成不得提前退役，不得重复副作用。禁止固定模拟 Hz、指令数、每次跨页往返作为吞吐上限。

### 3.2 监督态平台操作（platform）

操作码 56 使用 `D,A,B,I`，`C` 和 `W` 保留为零。`I` 是无符号 32 位选择器，高 16 位为组号，低 16 位为组内操作号。高于 32 位的编码非法。执行前先检查监督态；用户态一律 `DENIED`，不得读取参数或产生任何设备操作。参数表是 `A` 指定的连续 `B` 个小端 u64，最多 128 个字；`B=0` 时 `A=0`，否则 `A` 非空、8 B 对齐且整表为可读普通内存。编码、参数或数量非法时 `INVALID`，不可读时 `FAULT`，未登记或未提供的操作 `UNSUPPORTED`。执行时以操作开始时的参数副本为准，完成后以 `D` 返回单个 64 位结果；有符号状态用二补码。异步等待期间保持同一次调用身份，恢复时只收取该次结果；同一条有副作用的指令只可提交和退役一次。

此指令用于固件和内核的机器操作。`svc` 只接受内核服务请求及可写完成信封，禁止用任意标记字或空回执选择平台操作。参数中的地址、范围和长度以字节计，位掩码和设备原生字段遵循各自规范。门控、映射、队列、端口和中断授权仍须逐项检查；监督模式没有额外的应用或文件权限。

下表列出 `操作号:名称(参数字数)`；各组独立编号，未列编号保留。组 1 完成核与上下文管理、入口和受控内存传送，组 2 查询硬件，组 3 至 6 提供设备原语。具体参数顺序和返回语义见[平台操作](./Platform.md)。

|组|操作|
|---|---|
|1|1:schedule(1)、2:slice(1)、3:pass(2)、6:take(1)、7:bound(3)、8:gate(0)、9:release(1)、14:apBootDirect(1)、15:tvbrRead(0)、16:tvbrWrite(1)、17:irqMask(1)、18:irqUnmask(1)、19:irqEoi(1)、20:irqNesting(0)、21:irqWaitGeneration(2)、22:irqWaitActive(2)、23:irqWaitArm(5)、24:irqWaitCancel(1)、25:irqWaitComplete(2)、26:irqWaitTake(2)、31:onlineMask(0)、33:dwell(1)、34:mmap(3)、35:munmap(2)、36:core(0)、37:install(3)、39:hertz(2)、40:capture(2)、41:restore(2)、42:attach(5)、43:smpLoad(1)、44:smpStore(2)、45:smpCas(3)、46:smpFetchAdd(2)、47:entry(3)、48:request(1)、49:mapRange(5)、50:gpuQueue(4)、51:taskTransfer(5)、52:taskBranch(5)、53:dropContext(1)、54:moduleCommit(5)、55:moduleSymbol(4)|
|2|1:query(3)|
|3|1:accel(5)、2:present(0)|
|4|1:state(1)、2:char(2)、3:xchg(3)、4:bulk(3)、5:offer(5)、6:carry(5)|
|5|1:face(3)、2:select(3)、3:draw(2)|
|6|1:clear(2)、2:clip(4)、3:unclip(0)、4:present(0)|

## 4. 本协议不规定

不规定实现语言、内部分配算法、线程数或默认设备型号；不得将这些条件、模拟频率或未列公式当作符合性要求。

## 5. 不符合示例

1. 将 id 写作 zcp3。
2. 用别名代替 cores。
3. 接受 cores=0 或负数。
4. 以全角字符替换 ASCII 标识。
5. 把某个文件名对应循环替换为宿主完成整条命令。

## 6. 修订记录

2026-12-13：建立独立主标识；旧布局、编号、上限和隐式默认值均不继承。
