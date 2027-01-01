# Obr ZKABI2 客户端

`obr.abi.core` 是源码库，可编入 ZBIN 可执行文件或共享库。编译器在 `main` 建立 `r61` 线程头，启动绑定来自 `r1` 指向的只读启动块。同一线程里的主程序和共享库递增同一个 `lastTag`。没有绑定时，请求在用户态返回 `DENIED`；不会发 `svc`。标签耗尽返回 `OVERFLOW`。

## 字节接口

```obr
import obr.abi.core;

// 返回 Wire.md 状态；used/detail 为 CQ 字段（两个独立的 long）。
deRfun request(long op, long input, long inputs, long output, long outputs,
               long deadline, long* used, long* detail): long;
```

`input`、`output` 指向各自的向量表。每项是两个小端字 `(address, bytes)`，表 8B 对齐，段长度为正。空方向传 `0, 0`。向量按顺序拼接；参数与结果均按登记表编码，`text/bytes` 的 8B 长度头可以和正文分段。`deadline` 是绝对单调纳秒，`0` 表示无显式期限。调用方提供本空间已映射的有效内存，并独占向量表、数据缓冲和结果字直到调用结束；可写区域不能和其他区域重叠。CPU 检查映射、权限及真实后备别名。客户端构造 96B SQ 和 64B CQ，校验完成键、`svc`/CQ 状态、结果容量及 `detail`。`SMALL` 通过 `detail` 返回所需字节，调用层判断是否可以续作。`LOST` 表示无法确认完成，不能盲目重试。

`requestStatus` 将 Wire 状态集中转换为库层负错误；`OVERFLOW=-75`、`STALE=-116`、`CANCELLED=-125`、`TIMEOUT=-110`、`LOST=-67`，其余使用 `obr.sys.status` 中对应的负值。`entryCount(environment)` 和 `entryItem(environment,index,&address,&bytes)` 借用只读 argv/env 条目，地址是字节地址、文本没有结尾零。

## 操作一览

| 接口 | 操作与单位 |
|---|---|
| `identity` / `pid` / `ppid` / `tid` | 1，身份五字快照 |
| `obr::exit::once(code)` | 先排空共享 stdout 再发 4，码值 0..255；成功不返回 |
| `open(path,mode)` / `openBytes(address,count,mode)` | 5，`mode` 为 ZNP2 位掩码：读 1、写 2、创建 4、排他 8、截断 16、追加 32；字符串版本在字节缓冲编码 UTF-8 |
| `close(fd)` | 6 |
| `read(fd,address,count)` / `write(fd,address,count)` | 7/8，当前游标；标准流和管道也用这一对。读允许 EOF 0，写允许正的短写 |
| `readInto(fd,offset,address,count)` / `writeFrom(fd,offset,address,count)` | 9/10，绝对字节偏移，不改变共享游标，不用于管道或终端 |
| `seek(fd,offset,0)` / `flush(fd)` | 11/12，绝对字节偏移 / 等待此前的写持久化 |
| `pipePair` / `dup` | 13/14；管道锁仍复用普通的 7/8 |
| `mapMemory` / `free` / `protectMemory` | 18/19/20，地址、偏移、长度按字节；`obr::mem::alloc` 用私有匿名读写映射，分配失败返回 0 |
| `spawnWithHandles` / `spawn` / `wait` / `exec` | 2/3/39；args/env 是 `bytes` 包裹的重复 `text`，继承是 `bytes` 包裹的 `(父句柄,子句柄)` 对；退出码 0..255 |
| `waitChild` | 83；PID 为 0 时选择任意子进程，标志 1 为非阻塞，标志 2 包括停止事件 |
| `signal` / `kill` | 29；`signal` 用协议号 1 中断、2 停止、3 继续、4 终止；`kill` 只接等价的 POSIX 2/19/18/15 |
| `statPath` / `statHandle`、`listAt` / `releaseSnapshot` | 15/55、16/17；元数据是 ZNP2 七字 `Meta`；目录使用快照和游标 |
| `cwd` / `chdir`、`makeDirectory` / `remove` / `rename` | 30/31、32/33/34；路径按 UTF-8 字节计长 |
| `resize` / `setMetadata` / `syncDirectory` / `umask` | 35/36/37/56；长度为字节，修改时间为 Unix ns，`umask` 使用低 9 位 |
| `randomInto` / `clock` | 40/41；任意二进制熵字节、单调和墙钟 ns |
| `pty` / `terminal` / `setTerminal` / `sessionCreate` / `setpgid` | 45/46/47/48/49；返回或使用进程本地句柄，PTY 尺寸按列、行排列；`getpgid/getsid` 查询 52 的可见进程记录 |
| `credentials` / `uid` / `gid` / `euid` / `egid` | 70，按 `ruid rgid euid egid` 返回快照 |
| `access(path,mode)` | 71，按真实凭证检查，权限位为执行 1、写 2、读 4，0 检查存在性 |
| `termPathAt` / `termPath` | 72，查给定句柄的终端路径；控制终端使用全一哨兵 |
| `redirect` / `dup2` / `dup3` | 73，复制到目标描述符槽，flags 位 0 为 CLOEXEC；返回值是新句柄，可能含代际号 |
| `sysconf` / `memInfo` | 74/75；`memInfo` 和 `obr.proc.pages` 返回字节 |
| `statExtended` / `updateMetadata` / `renameChecked` | 90/91/98；扩展元数据、带字段掩码的原子更新、带条件的原子改名 |
| `managedLaunch` / `managedControl` / `privateRecord` | 101/102/103；受限作业的稳定对象、控制与私有记录 |
| `volumeUsage` / `allocatedBlocks` | 104/105；卷字节与 VFS 节点单次采样、按路径查询实际分配的 512 B 块数 |
| `procCount` / `procRead` / `accountingRecord` | 52/106/107；可见进程计数、完整进程采样、授权的审计/会话/登录记录 |
| `resourceLimit` / `threadAffinity` | 108/109；本进程执行的资源限制与本进程线程生效的核心掩码 |
| `removeChecked(path,flags,expectedObject,expectedModified)` | 110；满足类型及可选对象、修改时间条件时原子删除；无返回正文 |

`obr.fs.stream` 提供对应字节流入口。`obr::stream::writeAll(fd,address,count)` 与 `obr::abi::writeAll` 续写当前游标；四参 `writeAll(fd,offset,address,count)` 同时推进缓冲地址和绝对偏移。传给下一次调用的是已确认前缀之后的字节地址（`address + wrote`）。`writeAll` 失败时已写前缀可能存在；需要精确跟踪进度时逐次调用 `write` 或 `writeFrom`。需要单次操作的管道原子性时使用 `write`，`writeAll` 可分成多次调用。

### 标准流和退出

- `obr.sys.stdout`、`obr.sys.io` 和 `obr.term.out` 共享一份 `obr.sys.print.zdll` 缓冲。文本按 `obr::text::encodeChunk` 编码。缓冲满或显式 `flush()` 时顺序写句柄 1；`term.out` 的非空输出随即排空。`flush()` 保留短写后尚未确认的尾部，调用方可重试排空；追加调用失败可能已有部分输入被接纳，不能重发整段。需要持久化时，在排空后显式发操作 12。混用原始 stdout 写或更换 stdout 前也应先排空。
- `obr::exit::once`、`obr::process::exit` 先排空 stdout；失败返回负状态，未提交操作 4。`obr::abi::exit` 是直接退出入口。编译器的 `main` 返回同样直接退出，应用返回前要显式排空。并发输出前在启动线程中初始化一次（空缓冲调用 `flush()` 即可）；退出前停止其他输出线程。当前编译器的局部 `static` 首次初始化不是原子的。
- `obr.sys.stdin` 用操作 7 顺序读取；`obr.term.in` 读取一行 UTF-8，剥离 LF/CRLF，最多 8192 字节。它不读过下一行；I/O 失败前已读字节不会回退。需要保留部分进度、处理二进制或实现交互编辑时，使用原始 stdin 字节流。

### 进程与环境

- `entryText(false,index,...)` 解码 argv；`entryText(true,...)` 只读原始环境，不受覆盖影响。`envGet/envCount/envNameAt` 看到 `envSet/envClear` 后的有效视图；`envSnapshot(&status)` 返回独立副本。启动块始终只读；当前每个源码链接实例用同一把进程内锁发布不可变环境数组。独立编入不同 ZBIN 模块的实例不自动合并覆盖：跨模块应指定唯一环境所有者，或显式传递 `envSnapshot`。集合堆耗尽行为仍受 C 组运行时约束。
- `spawn/exec` 的 `env=null` 继承该实例的有效环境，显式空数组传空环境。`spawn` 默认映射 0/1/2，通过 `stdIn/stdOut` 替换子端 0/1；`-1` 按默认标准流继承。`spawnWithHandles` 使用调用方给的完整映射表。`core` 只接受 0 或 -1（系统调度）；正指定核没有登记。`wait` 只收割退出事件；PID 为 0 时用 83 等待任一子进程。成功 exec 不恢复旧映像调用点。

### 等待与非阻塞

默认 `read/write/wait` 是同步调用，无显式截止；空管道仍有写端时读会等待，最后写端关闭且排空才是 EOF。`watchMany(pairs,count,events,deadline)`（28）接收连续的 `(handle,mask)` 字对，按输入顺序返回同样数量的事件字；未就绪项为零，成功至少有一项非零。两个缓冲不重叠且在调用期间独占。`watch(fd,mask,deadline)` 是单项包装。就绪位为读 1、写 2、关闭 4；`readUntil/writeUntil` 用同一个 SQ 的绝对单调 ns 截止约束真正的 I/O，可以处理就绪被其他消费者抢走的竞态。`AGAIN` (`-11`) 是无进展/信用不足，`TIMEOUT` (`-110`) 是未提交到期，`CANCELLED` (`-125`) 是成功撤销；库不轮询或自动重发。已过期截止并不等价于 poll。协议没有句柄 `O_NONBLOCK`；子进程需使用 `waitChild(0,1,...)` 进行非阻塞退出收割。`LOST` 不能当成未提交重放。

终端应由唯一控制方用 `setTerminal(fd,columns,rows,flags,foreground)` 一次提交完整状态。旧的单字段适配器（`setTermMode`、`setTermForeground`、`winPlace`）先读再更新，调用方须序列化状态变更，不能把旧返回值视为原子交换的结果。原始模式为 0；默认标志 7 控制 LF 行交付、回显、控制字符。

## 调用约束

1. **字节流**：用字节地址 `address + i` 和字节容量 `alloc(count)`。普通流用 `read/write`，定位读写用 `readInto/writeFrom`。`OpenRead/OpenWrite/OpenReadWrite/OpenAppend` 为 1/22/3/38；重定向调用方应采用操作 73 返回的新句柄。
2. **缓冲**：`readBytes/writeBytes` 使用私有映射作为暂存，原始字节接口不分配映射。`readBytes` 的最终 `array[long]` 由编译器集合分配器创建，集合堆不足时停机；需要可恢复的不足处理时使用调用方拥有的缓冲。暂存映射不足返回 `NoMemory`。
3. **目录与元数据**：`listPage` 每次独立获取并释放快照；完整遍历用 `listAt` 保存 `(snapshot,next)`，随后 `releaseSnapshot`。基本字段用 `statPath`，设备、链接计数、访问时间、状态变更时间和安全上下文用 `statExtended`。

### 能力边界

| 情况 | 入口和消费者 |
|---|---|
| 文件 | 33 是通用删除；仅删除空目录使用 `removeChecked(path,2,0,0)`。条件冲突、类型不符或不支持时不回退。路径元数据没有不跟随符号链接的选择。104 的节点数只反映本机 VFS 登记状态；105 不以逻辑长度推算分配量。 |
| 进程与审计 | 106 的每次调用采样一个实例；库将 Wire 退出态 2 转为公开僵尸态 5。107 的环已覆盖项报 STALE；它与 54 的分页不同。108 只处理内核实际支持的资源；44 不区分用户态、内核态或累计子进程时间。没有可调整的进程 break，使用匿名映射分配内存。 |
| 终端 | 45 返回一对句柄，47 更新完整终端状态。PTY 编号、锁存、任意控制终端接管/释放、原子模式交换及队列排空/丢弃没有等价的操作。 |
| 硬件与显示 | `hardwareInfo(seat,field,index,&value)`（111）读取一个公开硬件值；失败不改变 `value`。处理器字段 5、6 查询调用核，index 为 0。`displayMode(0,width,height)` 或 `displayMode(1,0,0)`（112）仅确认向驱动提交，须另行确认面板尺寸与 `/boot/display` 才能报告设置完成。 |

## 验证

在仓库根执行 `node Toolchain/kabi-client.test.mjs`、`node Toolchain/kabi-query-sdk.test.mjs` 和 `node Toolchain/zbin-text.test.mjs`。111/112 及 `display`、`lscpu`、`mount`、`umount` 的普通用户态专项为 `node Toolchain/hardware-commands.test.mjs`。测试以真实 `ZbinRuntime` 执行默认编译器生成的 ZBIN，通过可控接收端在 ZCP3 `svc` 检查实际内存和返回路径。客机内核到终端、NAS 的验收单独进行。
