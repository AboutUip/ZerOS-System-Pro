# ZCP3 监督态平台操作

本页给出 [ZCP3 §3.2](./ZCP3.md#32-监督态平台操作platform) 中 `platform` 的参数及结果。编号只在各自的组内有效。例如 `core()` 的选择器是 `0x00010024`，`offer` 是 `0x00040005`。调用前，`A` 指向的参数表必须符合 `B` 指定的字数；无参数时两者均置零。表内每个槽都是一个小端 u64。下文不带单位的地址、区间、偏移和长度都以字节计。寄存器、掩码和浮点位型按原值传递。

指令级的权限、参数表、选择器或访问错误按 [调用约定](./CallingConvention.md) 陷入。以下条目中，无返回数据的操作成功时写零；有数值结果的操作按约定返回，负状态按有符号二补码表示。操作不得从可执行文件名、用户代码内容或虚拟核号推断应用身份。`platform` 没有用户进程入口；应用与驱动向内核提交 [ZKABI2](./ZKABI2.md) 请求。

## 组 1：执行与内存控制

目标核必须存在。改变另一核的运行状态、绑定、上下文或映像需要监督授权；不允许在目标仍执行或存在冲突租约时覆盖它。`gate` 是唯一处理客体请求的监督核。槽只存受保护的任务上下文，不能作为用户地址解引用。

|操作|参数和结果|
|---|---|
|1 `schedule`|`core`：调度已安装且可运行的目标。|
|2 `slice`|`count`：设置本核一次执行的指令预算；零解除该上限。中断和显式让出仍然生效。|
|3 `pass`|`core,value`：把一个字交给目标保持位，不能覆盖尚未消费的值。|
|6 `take`|`destination`：取一个通知；取到时写一个字并返回 1，无通知返回 0。允许等待通知或计时事件。|
|7 `bound`|`core,origin,length`：为目标绑定物理窗口，检查完整跨度。|
|8 `gate`|无参数：登记本核为监督核；不能抢占另一核已取得的登记。|
|9 `release`|`core`：撤销目标的已停止安装及其持有的资源。|
|14 `apBootDirect`|`core`：启动已准备的辅助处理器，返回启动结果。|
|15–16 `tvbrRead`、`tvbrWrite`|读无参数，返回中断向量表基址；写 `base`，要求 4 KiB 对齐，返回状态。|
|17–20 `irqMask`、`irqUnmask`、`irqEoi`、`irqNesting`|前三项各取一个 `line` 并返回状态；最后一项无参数，返回当前嵌套深度。|
|21–22 `irqWaitGeneration`、`irqWaitActive`|`cpu,line`：分别读取等待代次和活动等待状态。|
|23 `irqWaitArm`|`cpu,line,task,token,generation`：按观察到的代次安装等待者；0 表示已登记，1 表示已完成，非法请求返回负状态。|
|24 `irqWaitCancel`|`waiter`：移除对应登记，返回移除数量。|
|25–26 `irqWaitComplete`、`irqWaitTake`|`cpu,line`：完成等待或收取已就绪者，返回任务号，零表示没有可交付的任务。|
|31 `onlineMask`|无参数，返回在线核掩码。|
|33 `dwell`|`milliseconds`：等待 0 至 1000 毫秒。|
|34–35 `mmap`、`munmap`|`port,handle,length` 映射授权的设备数据，返回起址；`address,length` 解除同一映射。|
|36 `core`|无参数，返回当前核序号。|
|37 `install`|`core,address,bytes`：使用已暂存依赖验证并安装 ZBIN。返回状态；失败保留原安装，未发布依赖不得带入下一个批次。|
|39 `hertz`|`core,hz`：设置目标核的计时参数。|
|40–41 `capture`、`restore`|`core,slot`：在停止核与空槽间移交完整上下文，或从占用槽恢复到停止核。成功恢复消费原槽，不自动调度。|
|42 `attach`|`core,address,bytes,name,nameBytes`：为下一次安装或模块提交暂存命名 ZBIN 库，返回状态。|
|43–46 `smpLoad`、`smpStore`、`smpCas`、`smpFetchAdd`|第一个参数为共享锁区内的位置。读返回值；写追加 `value`；比较交换追加 `expected,desired`，成功返回 0，比较失败返回 1；取加追加 `delta`，返回旧值。访问原子且有序。|
|47 `entry`|`core,address,bytes`：为尚未运行的新安装发布一次只读[进程入口](./CallingConvention.md#进程入口数据)快照并设置 `r1`，返回状态。|
|48 `request`|`core`：返回该核正在等待且可由监督核处理的 SQ 物理地址，不存在时为零。|
|49 `mapRange`|`core,action,address,bytes,rights`：按 [ZMP2](../Memory/ZMP2.md) 处理匿名映射 2、收权或保护 3、解映射 4。映射返回地址，其他成功返回零。|
|50 `gpuQueue`|`action,binding,address,bytes`：1 建立、2 提交、3 收取、4 关闭。队列按绑定隔离，收取返回写入长度。|
|51 `taskTransfer`|`core,action,address,physical,bytes`：1 从任务读到物理缓冲，2 从物理缓冲写到任务，3 读一个对齐的 8 字节字，4 将任务区间绑定到共享后备，5 对 1..4194304 字节的私有可读 RAM 快照取 SHA-256，6 取得当前安装的程序与所有模块的 SHA-256 度量（`address=0,bytes=32`）。前三项返回传输量；第 4 项 `physical` 指向三字 `(backing,offset,logicalBytes)`，返回共享操作结果；第 5、6 项成功时写入 `physical` 指向的 32 字节普通监督缓冲并返回 32。必须逐段检查权限、映射代次、请求与别名冲突。|
|52 `taskBranch`|`core,slot,entry,stack,argument`：以一个空槽接收派生上下文。末三字全零表示写时复制的子进程；否则是共享地址空间的新线程，要求独立可写栈和可执行入口。|
|53 `dropContext`|`slot`：回收暂停上下文及其地址空间引用，不释放其余线程仍持有的空间。|
|54 `moduleCommit`|`core,address,bytes,name,nameBytes`：对当前请求原子提交命名模块及依赖，返回正模块号或错误。|
|55 `moduleSymbol`|`core,module,name,nameBytes`：在任务自己的已提交模块中解析导出名，返回任务地址或错误。|

## 组 2 至 6：板卡与绘制

|组与操作|参数和结果|
|---|---|
|2:1 `query`|`seat,field,index`：读取指定设备查询项。处理器 seat=1 的 24、25、26 只供监督端查询用户地址空间的驻留、共享和虚拟字节数，index 为驻留核号或 `2^32 + 上下文槽号`。缺少对应空间时返回 −1，不输出地址或内存内容。|
|3:1 `accel`|`opcode,a,b,c,d`：向图形设备提交一个操作，后四个字保留 binary64 位型；返回该操作的结果。|
|3:2、6:4 `present`|无参数：提交当前绘制结果。呈现时刻须通过独立的显示反馈验证。|
|4:1 `state`、4:2 `char`|`port` 读取端口状态；`port,offset` 读取标识中的指定字符。|
|4:3 `xchg`|`port,direction,data`：交换一个字并返回应答。|
|4:4 `bulk`|`port,address,count`：将已准备的应答写入指定缓冲，返回写入量。|
|4:5 `offer`|`port,request,length,reply,limit`：提交设备请求，成功返回应答长度。|
|4:6 `carry`|`port,handle,offset,address,count`：从已授权句柄按偏移传送，返回实际长度。|
|5:1 `face`|`address,bytes,ppem`：装入字体数据，返回字体面编号。|
|5:2 `select`|`face,x,y`：选择字体面与像素坐标。|
|5:3 `draw`|`address,count`：从指定地址读取 `count` 个小端 u32 Unicode 标量并绘制。|
|6:1 `clear`|`rgb,alpha`：使用 RGB 颜色与透明度清屏。|
|6:2 `clip`、6:3 `unclip`|`x,y,width,height` 设置剪裁矩形；无参数解除剪裁。|

设备访问先核对端口、绑定代次及缓冲范围。传输失败不得把未完成的数据作为成功应答发布。参数表之外的设备缓冲遵守对应设备的范围和权利约束。字体与绘制只处理图形数据，不解释文字输入上下文、快捷键或剪贴板意图。
