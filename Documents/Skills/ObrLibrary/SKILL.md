---
name: obr-library
description: >-
  说明 ZerOS 当前 Obr 标准库支持什么：模块在 Compiler/ObrCompiler/lib/obr 的十四个组目录里，
  模块名是 obr.<组>.<模块>，import 不写 .mr。
  写或审查 import obr、#DYN、星号导入或 lib/obr 下的模块时先读本技能。
  语法在 obr-language。一份模块选源码链接还是动态库，按 Documents/Rules/lib-module-link.mdc。
---

# Obr 标准库

本技能只说明当前库支持什么。语法、类、失败值和指令表面在 `Documents/Skills/ObrLanguage/SKILL.md`。下面的名单与 `Documents/Rules/lib-module-link.mdc` 的定稿一致，并与 `Compiler/ObrCompiler/lib/obr/` 的十四个组目录一致。每个模块用一两句说明它提供什么。

## 模块怎么放

官方库在 `Compiler/ObrCompiler/lib/obr/` 的第二层。根上只有组目录，没有模块文件。组是 `abi`（私有窗口运行时，只给公共库实现使用）、`audit`、`draw`、`env`、`fs`、`mem`、`proc`、`protocol`（生成的协议常量头）、`stat`、`sync`（阻塞互斥锁）、`sys`、`term`、`text`、`time`。

模块名是 `obr.<组>.<模块>`。用户写的 `import` 不带 `.mr`。磁盘上头文件仍是 `lib/obr/<组>/<模块>.mr`，函数体仍是旁边的同名 `.obr`。清单跟着头文件，例如 `lib/obr/env/args.manifest`。

`import obr.sys` 解析搜索路径上的平铺 `obr.sys.mr`。`ZerOS-PRO/Resource/User/obr.sys.mr` 继续能被这个名字找到。`sys` 组里的模块写成 `obr.sys.<模块>`。

## 怎么 import

`import obr.text.num;` 按模块名找 `lib/obr/text/num.mr`。`import obr.<组>.*;` 只装该组目录里的直接子模块，按模块名排序。只取搜索路径里 `obr/<组>/` 中的 `*.mr`，模块名是 `obr.<组>` 加上文件主名。子目录里的更深头文件留在原处。这一层没有 `*.mr` 时报「星号导入没有子模块」。

星号只写在模块名末尾。`import obr.*.b;` 报「星号不能出现在模块名中间」。`import *;` 报「不能写成 import *;」。同一个子模块被点名和星号各带一次时只算一次。星号导入不改变这一模块的链接方式。

源码库的函数体仍并进链接。动态库仍要调用方写 `#DYN`，函数体不链进程序。

正例是 `Compiler/ObrCompiler/examples/lib-form/use-stat.obr` 的 `import obr.stat.*;`。它只展开 `lib/obr/stat/` 里的直接头文件。例子旁边 `obr/stat/nest/` 里的头不进入这次 import。

## 动态库

已公布的动态库是 `obr.sys.print`、`obr.sys.oct`、`obr.fs.path`、`obr.text.line`、`obr.sys.io`。调用方写 `#DYN`。运行时路径是 `/lib/模块名.zdll`，模块名就是 `import` 的名字。函数体不链进程序。换掉这个 `.zdll` 之后，已经编好的程序下次启动用新实现。

`ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs` 把这五份编成 `/lib/obr.sys.print.zdll`、`/lib/obr.sys.oct.zdll`、`/lib/obr.fs.path.zdll`、`/lib/obr.text.line.zdll`、`/lib/obr.sys.io.zdll`。部分程序在源码出现 `import obr.sys.print` 时仍会把 `lib/obr/sys/print.obr` 链进去。要装 `/lib/obr.sys.print.zdll` 的源文件仍然写 `#DYN`。

## 调用处展开

`obr.draw.font` 由编译器在调用处展开。不编 `/lib/模块名.zdll`，调用方不写 `#DYN`。头文件是 `lib/obr/draw/font.mr`。

## 源码库

其余有函数体的模块是源码库。`.mr` 声明，`.obr` 函数体，完整编译和程序链在一起。清单若有，只写 `impl`，不写 `zdll`。模块改了就要重编依赖它的程序。

当前带清单的是：`obr.env.args` 并进 `args.obr` 和 `../text/num.obr`；`obr.env.env` 并进 `env.obr`、`../text/num.obr` 和 `../text/text.obr`；`obr.sys.atomic` 并进 `atomic.obr`；`obr.sys.os`、`obr.sys.smp`、`obr.sys.math`、`obr.draw.ui`、`obr.draw.font`、`obr.gpu` 各并进旁边的同名 `.obr`。没有清单的源码库，把实现 `.obr` 和程序一起交给编译器。`obr.sys.flow` 并进 `flow.obr` 和 `../proc/proc.obr`。

## audit

- `obr.audit.audit`：`count` 读出已经追加的审计条数。`seq`、`pid`、`kind`、`arg0`、`arg1`、`result` 按记录下标读出这一条的对应字段。
- `obr.audit.auth`：`mint` 签发一张票据，`commit` 提交一张已经签发的票据。系统调用 98 和 99 留在这一模块。
- `obr.audit.conf`：`ask` 按键读这一次配置，成功时把交回的数原样返回。它只读配置。
- `obr.audit.wtmp`：`count` 读出已经追加的登录记录条数。`pid`、`user`、`tty`、`state`、`at`、`seq` 按记录下标读出这一条。

## draw

- `obr.draw.font`：`face`、`select`、`draw` 由编译器在调用处收成已有的 `gpu.accel`，操作码是 40、41、42。调用方自己把标量按小端放进连续的 4 个八位组。调用方不写 `#DYN`。
- `obr.draw.ui`：布局、样式、文字、原点和按键。`pad`、`span`、`align`、`meter` 是整数运算。`rect`、`text`、`bar` 等绘制收成 `gpu.accel`，`width`、`height` 读已经发布的帧边。
- `obr.draw.widget`：`bar` 画一条高 28 的选择器。`row` 画下拉列表的一行。它们不保存当前项，点中与否由调用方用 `obr::ui::hit` 判断。

## gpu

- `obr.gpu`：`dispatch(dst, left, right, count, op)` 和 `reduce(dst, src, count, op)` 在客机内存上运行 ZGP2 通用计算，操作码 44、45 走已有 `gpu.accel`。地址是位地址，目标不得与源重叠；`op` 与 ZGP2 dispatch/reduce 登记一致。

## drv

- `obr.drv`（`lib/obr/drv.mr` + `drv.obr` + `drv.manifest`）：驱动侧 DeviceBus/输入枢纽封装，走服务 170/171。`window`/`bytes` 取当前任务窗口与 `+131072` 字节区；`slotCount`、`slotGet`、`slotStringEquals`、`findSlot` 用于槽表发现，`currentBinding`/`currentSlot`/`currentGeneration` 查当前驱动绑定；`claim`/`release`/`recv`/`send` 管理 mailbox；`inputAttach`/`inputSubmit`/`inputClose`/`inputActiveCount` 管理输入端点。窗口与参数偏移对齐 170/171 契约，错误码原样返回；`.zo` 驱动通过本模块操作设备，不直接依赖旧输入固定地址或旧服务 58/59/62/64/72/83。

## env

- `obr.env.args`（旧兼容）：从 `main` 的 `array[string]` 里认旗标、取值、按下标取一项，或从某个起点交出后面的每一项。`has`、`value`、`number`、`at`、`rest` 是这五条入口。
- `obr.env.cli`：无 home 的标准命令行解析，`at`、`has`、`value`、`number`、`rest` 只使用规范负 errno 状态。
- `obr.env.chdir`：`to` 把当前目录改成给出的路径，走系统调用 83。
- `obr.env.cwd`：`read` 读出当前目录，交回路径字符串，走系统调用 82。
- `obr.env.env`：`get`、`set`、`clear` 按名字读写或删掉一条环境变量。`names` 列出已经发布的名字，`number` 把值收成整数。

## fs

- `obr.fs.attr`：无 home 的扩展属性与安全上下文接口，`getContext`/`setContext`、`getXattr`/`setXattr`/`listXattr`/`removeXattr` 统一使用规范负 errno 状态。裸缓冲接口保留零拷贝；`getBytes`/`setBytes` 用元素 0…255 的 `array[long]` 读写至多 4096 个任意八位组（含 NUL 与非 UTF-8），flags 0/1/2 是覆盖/仅新建/仅替换，`names` 解码以 NUL 分隔并以 NUL 结尾的 UTF-8 属性名列表。缺失属性是 `NoData`（旧 Replace ABI 无法区分属性缺失与路径缺失，二者都映射为 `NoData`），小缓冲是 `Range`，非法 flags、越界字节和畸形名称列表是 `Invalid`。
- `obr.fs.binary`：无 home 的路径级安全二进制文件接口，`read`/`write`/`append` 用元素 0…255 的 `array[long]` 读取、覆盖或追加文件，单次至多 262144 个八位组；读取在超限前实际探测下一个字节并抛 `TooBig`。`copy` 以至多 262144 个八位组分块复制普通文件，持续处理短读到 EOF，目标不存在时创建；同路径或相同非零 `(dev, ino)`、非普通文件抛 `Invalid`。所有路径负责关闭已打开的描述符，流操作失败优先于关闭失败。
- `obr.fs.directory`：无 home 的统一目录接口，`list` 返回带种类/长度/模式/属主/时间的 `Entry` 列表，`names` 返回名字列表。
- `obr.fs.info`：无 home 的统一元数据接口，`stat(path)` 一次取得种类、长度、12 位模式、属主、设备号、inode、链接数、三个毫秒时间和安全上下文。
- `obr.fs.ops`：无 home 的路径操作，`makeDirectory`/`makeDirectoryMode`/`makeDirectoryWith`、`makeDirectories`/`makeDirectoriesMode`、`remove`、`rename`、`chmod`、`chown`、`setTimes`、`access`、`chdir`、`cwd`。`DirectoryOptions` 同时表达可选的完整 12 位 mode 与 `ContextKind.Inherit/Default/Explicit`；显式上下文必须非空，非显式模式不得附带标签。`makeDirectories` 是旧 `obr.fs.layer.make` 的公共替代，逐级创建缺失父目录，已存在目录成功，已有文件等冲突保留原创建异常；支持绝对/相对路径与重复斜杠，`.`、`..` 按实际路径顺序逐级解析而不做词法折叠，空路径抛 `Missing`。`makeDirectoriesMode` 对每个新建层传递完整 12 位 mode，不修改已有目录模式，越界 mode 在创建前抛 `Invalid`。`setTimes(path, access, modify)` 成对设置访问与修改时间，参数是从 Unix 纪元起的完整有符号 `long` 毫秒值；不创建、打开或截断路径，不改变 mode/uid/gid，首版不提供单独保留或 `UTIME_OMIT`。
- `obr.fs.stream`：无 home 的阻塞字节流基础层，拥有标准描述符和打开模式常量，提供 `open`/`readInto`/`writeFrom`/`writeAll`/`seek`/`close`/`writeText`。`readBytes`/`writeBytes` 用元素 0…255 的 `array[long]` 安全读写至多 262144 个任意八位组（含 NUL 与非 UTF-8）；读取返回实际长度或 EOF 空数组，写入处理短写，非法参数、偏移溢出和异常后端计数分别映射为 `Invalid`/`Io`，临时堆块在后端失败与释放失败路径均有明确处理。`writeAll` 的成功返回值是实际写入的总字节数，不是 0 状态；`writeBytes` 确认完整写入后才把这个值归一为 0 再交给 `streamRelease`，短写仍映射为 `Io`。
- `obr.fs.watch`：无 home 的文件系统变更监视，`sequence`、`poll`、`pollAny`。
- `obr.fs.access`：`check` 按路径和方式查看能不能用。失败收成这一模块自己的状态枚举。
- `obr.fs.at`：`open` 按目录描述符和路径打开一条已经存在的路径，交回描述符。它只打开。
- `obr.fs.dir`：`names` 列出这一层的名字，`current`、`change` 读写当前目录。`make`、`remove` 建立或删掉一层目录。
- `obr.fs.fd`：围绕文件描述符做复制、关闭、改权限和属主、打开或建立、追加写、读写字符串、读下一条目录名，并读出已打开文件的长度、方式、节点和块数等字。
- `obr.fs.handle`：无 home 的公共描述符/句柄层，`pipe`、`dup`、`dup2`、`dup3`、`setCloexec`、`fstat`、`fchmod`、`fchown` 使用规范负 `obr.sys.status` 状态与 `@Fails`。`dup3` 保留 CLOEXEC；`setCloexec` 通过 `dup+dup3+close` 在原 OFD 上设置/清除，不新增 `fcntl` 系统调用。`fstat` 返回 `Stat` 元数据，管道报告 `TypeFifo`，NAS-backed fd 走真实 NAS 元数据，VFS 没有时间 backing 的字段保持 0。
- `obr.fs.file`：`read`、`write` 按路径读写整段文本。`append` 接到末尾，`copy` 复制到另一个路径，`line` 从路径读出下一行。
- `obr.fs.item`：`look`、`make`、`remove`、`rename` 按路径查看、建目录、删除或改名。`permit`、`owner`、`reach`、`mode` 改权限、改属主、询问能不能用，或读出已有权限位。
- `obr.fs.keep`：`open` 打开路径并保留已有内容。它保持原有正文，走打开而不是创建那条系统调用 6。
- `obr.fs.layer`（旧兼容）：`make` 沿一条路径把缺的目录逐层建出来，每一层调用 `obr.fs.item` 的 `make`；新代码改用无 home、规范负 errno 的 `obr.fs.ops.makeDirectories`。
- `obr.fs.mk`：`file` 创建或截断一个普通文件，交回描述符。
- `obr.fs.mode`：`place` 改一条路径的权限位，走系统调用 70。
- `obr.fs.name`：`move` 重命名一个普通文件。`drop` 删掉一个普通文件。
- `obr.fs.own`：`place` 改一条路径的属主和属组。
- `obr.fs.path`：`norm` 把当前目录和相对路径收成绝对路径。成功返回 0，超过 512 个八位组返回 7，不访问文件系统。运行时路径是 `/lib/obr.fs.path.zdll`。调用方写 `#DYN`，函数体不链进程序。
- `obr.fs.piece`：`join` 把若干段路径接成一条。`parent`、`name` 拆出上一级和最后一段。点目录和上一级按字面删掉。
- `obr.fs.place`：`full` 把一条路径收成绝对路径。绝对路径保持原样。相对路径先读 `obr.fs.dir` 的当前目录，再把当前目录接在相对路径前面。
- `obr.fs.roll`：`paths` 把一个目录这一层的名字收成完整路径，停在这一层。
- `obr.fs.rw`：`open` 按读写打开一条已经存在的路径，并保留已有内容。
- `obr.fs.seek`：`move` 把一个已打开描述符的读写位置挪到新的地方。

## mem

- `obr.mem.heap`：无 home 的任务窗口堆入口，`alloc` 分配位数载荷，`free` 释放并返回规范状态。
- `memory` 指令声明头（`ZerOS-PRO/Hardware/Memory/memory.mr`，`import memory;`）：提供 `load/store*`、`move/moveBytes/spread/repeat/span/scan/scanv/compare/sum16/hertz/metric` 以及 ZCP3/ZBIN 专用显式堆 `alloc(long bytes): byte*` / `free(byte* block): long`。显式堆与 `obr.mem.heap` 的 guest 任务窗口堆语义不同：`alloc` 返回至少 16 字节对齐、清零的载荷，`bytes <= 0`/超大/堆耗尽返回 `null` 不 halt；`free(null)`/成功释放返回 0，未对齐/非法/重复释放/块头块尾损坏返回 -22；与编译器 bump 分配共用 DATA 堆高水位，只复用显式释放块，不回收字符串/集合/闭包/fail 等自动对象（无 GC）；`--legacy` 与 `-shared` 编译期明确拒绝。回归 `Toolchain/obr-pointer-memory.test.mjs`。

## proc

- `obr.proc.process`：无 home 的统一进程接口，`identify` 读身份；`count`/`at` 以弱一致视图枚举进程，`at` 一次读出 `ProcessInfo(pid,ppid,uid,state,core,exitCode)` 的完整记录；`find(pid)` 按进程号取得同一完整记录，非法 PID 抛 `Invalid`，未登记或枚举期间消失抛 `Missing`，僵尸记录仍原样返回；`isAlive` 复用 `find`，把未登记进程与僵尸（state 5）视为不存活；`spawn`/`run`/`exec` 接收 argv/env、标准流和核心号；`wait` 返回 `WaitResult`；`fork`、`exit`、信号/掩码/动作和进程组/会话接口统一使用规范负 errno 状态。
- `obr.proc.bind`：`own`、`seat` 读写当前进程主线程的 CPU 亲和掩码。`of`、`give` 对调用方给出的那一个线程做同样的读和写。
- `obr.proc.blank`：`once` 做一次空的系统调用，走系统调用 0。成功时把交回的 0 原样返回。
- `obr.proc.brk`：`at` 读或移动进程断点，走系统调用 30。请求地址原样送入。
- `obr.proc.doze`：`span`、`left`、`nanos` 按秒和纳秒暂停一次，走系统调用 93。`left` 把剩余时间交回调用方。
- `obr.proc.exec`：`start` 按路径启动一段程序，走系统调用 35。
- `obr.proc.exit`：`once` 按退出码走服务 28，和 `obr.proc.proc` 的 exit 同一扇门。监督核叫醒正在 wait 的父任务并卸下调用者，调用不返回。
- `obr.proc.fork`：`once` 派生一次，交回子进程号，走系统调用 33。
- `obr.proc.group`：`own`、`of` 读进程组号。`self` 让调用者把自己的进程组收成自己的进程号。`join` 让调用者加入同一会话里的另一个进程组。
- `obr.proc.id`：`uid`、`euid`、`gid`、`egid`、`pid`、`ppid`、`tid` 读调用者自己的号。`assume`、`enter` 改用户号或组号。
- `obr.proc.limit`：`current`、`maximum` 读出一个资源限制的当前值和上限。`place` 把这一对字写回去。
- `obr.proc.live`：`count` 读出当前活着的进程个数。`pid`、`parent`、`user`、`state`、`core`、`code` 按份读出对应字段。
- `obr.proc.map`：`span` 按长度预留一段用户地址，走系统调用 27。
- `obr.proc.mask`：`swap` 换掉自己的文件创建掩码，并交回上一字。
- `obr.proc.nodes`：`limit` 读出文件节点表的槽位数。`used` 读出已经占用的槽。
- `obr.proc.pages`：`total` 读出自己的物理页总数。`free` 读出空闲页数。
- `obr.proc.pipe`：`open` 打开一条管道，交回读端和写端两个描述符，走系统调用 18。
- `obr.proc.proc`：客程序的系统调用。`home` 是本核心的界限起点。打开、读写、等待、派生、管道和任务窗口都从这里进内核。
- `obr.proc.prot`：`place` 改一段地址的保护，走系统调用 29。
- `obr.proc.quit`：`all` 走系统调用 2，请求退出整组。
- `obr.proc.reap`：`once` 收一个已经退出的子进程，交回它的进程号。`code` 读出退出状态。
- `obr.proc.rest`：`span` 按秒和纳秒暂停，走系统调用 92。
- `obr.proc.run`：`status` 按路径运行一个程序，并等到它的退出状态。参数下标 0 是被运行程序的程序名。
- `obr.proc.session`：`count` 读出状态为活动的会话个数。`pid`、`user`、`tty`、`sid`、`state`、`start`、`end` 按表下标读出这一槽。
- `obr.proc.sid`：`own`、`of` 读进程会话号。`lead` 让调用者成为自己的会话首领。
- `obr.proc.signal`：`probe` 问一个进程在不在。`post` 把一个信号交给一个进程。`pending`、`clear`、`mask`、`ignore`、`usual`、`hand` 处理调用者自己的待处理位、阻塞掩码和处置。
- `obr.proc.span`：`octets` 读出一页有多少个八位组，走系统调用 95、键 30。
- `obr.proc.spawn`：`start` 按路径拉起子进程，交回子进程号，走系统调用 110。
- `obr.proc.unmap`：`drop` 释放一段已经预留的用户地址，走系统调用 28。
- `obr.proc.wait`：`ms` 按毫秒等待。负数在调用前失败。0 和正数交给已有的等待。
- `obr.proc.yield`：`once` 让出处理器一次，走系统调用 97。成功时交回 0。

## stat

这一组读 stat（系统调用 67）或 lstat（系统调用 68）缓冲里的一个字。`l` 开头的模块走 lstat，其余走 stat。

- `obr.stat.acct`：`of` 读 stat 缓冲里字节偏移 24 的 32 位字。
- `obr.stat.blocks`：`of` 读 stat 缓冲里字节偏移 56 的 64 位块数。
- `obr.stat.ctime`：`of` 读 stat 缓冲里字节偏移 80 的 64 位字。
- `obr.stat.end`：`of` 读 stat 缓冲里字节偏移 112 的 64 位字。
- `obr.stat.gap`：`of` 读 stat 缓冲里字节偏移 52 的 32 位字。
- `obr.stat.lacct`：`of` 读 lstat 缓冲里字节偏移 24 的 32 位字。
- `obr.stat.lblocks`：`of` 读 lstat 缓冲里字节偏移 56 的 64 位块数。
- `obr.stat.lctime`：`of` 读 lstat 缓冲里字节偏移 80 的 64 位字。
- `obr.stat.ldev`：`of` 读 lstat 缓冲里字节偏移 0 的 64 位字。
- `obr.stat.lend`：`of` 读 lstat 缓冲里字节偏移 112 的 64 位字。
- `obr.stat.lgap`：`of` 读 lstat 缓冲里字节偏移 52 的 32 位字。
- `obr.stat.llen`：`of` 读 lstat 缓冲里字节偏移 40 的 64 位长度。
- `obr.stat.lmark`：`of` 读 lstat 缓冲里字节偏移 96 的 64 位字。
- `obr.stat.lmtime`：`of` 读 lstat 缓冲里字节偏移 72 的 64 位字。
- `obr.stat.lnlink`：`of` 读 lstat 缓冲里字节偏移 20 的 32 位字。
- `obr.stat.lnode`：`of` 读 lstat 缓冲里字节偏移 8 的 64 位字。这个字是节点号加 1。
- `obr.stat.lnsec`：`of` 读 lstat 缓冲里字节偏移 88 的 64 位字。
- `obr.stat.lrdev`：`of` 读 lstat 缓冲里字节偏移 32 的 64 位字。
- `obr.stat.lseal`：`of` 读 lstat 缓冲里字节偏移 120 的 64 位字。
- `obr.stat.lstamp`：`of` 读 lstat 缓冲里字节偏移 64 的 64 位字。
- `obr.stat.lstat`：`of` 读 lstat 缓冲里字节偏移 16 的种类字。
- `obr.stat.lstgid`：`of` 读 lstat 缓冲里字节偏移 28 的 32 位字。
- `obr.stat.ltrail`：`of` 读 lstat 缓冲里字节偏移 104 的 64 位字。
- `obr.stat.lunit`：`of` 读 lstat 缓冲里字节偏移 48 的 32 位字。
- `obr.stat.mark`：`of` 读 stat 缓冲里字节偏移 96 的 64 位字。
- `obr.stat.mtime`：`of` 读 stat 缓冲里字节偏移 72 的 64 位字。
- `obr.stat.nlink`：`of` 读 stat 缓冲里字节偏移 20 的 32 位链接字。
- `obr.stat.node`：`of` 读 stat 缓冲里字节偏移 8 的节点字。这个字是节点号加 1。
- `obr.stat.nsec`：`of` 读 stat 缓冲里字节偏移 88 的 64 位字。
- `obr.stat.rdev`：`of` 读 stat 缓冲里字节偏移 32 的 64 位字。
- `obr.stat.seal`：`of` 读 stat 缓冲里字节偏移 120 的 64 位字。
- `obr.stat.stamp`：`of` 读 stat 缓冲里字节偏移 64 的 64 位字。
- `obr.stat.stat`：`length` 读 stat 缓冲里字节偏移 40 的 64 位文件长度。
- `obr.stat.stdev`：`of` 读 stat 缓冲里字节偏移 0 的 64 位字。
- `obr.stat.stgid`：`of` 读 stat 缓冲里字节偏移 28 的 32 位字。
- `obr.stat.trail`：`of` 读 stat 缓冲里字节偏移 104 的 64 位字。
- `obr.stat.type`：`of` 读 stat 缓冲里字节偏移 16 的种类字。
- `obr.stat.unit`：`of` 读 stat 缓冲里字节偏移 48 的 32 位字。

## sync

- `obr.sync.lock`：无 home 的阻塞互斥锁，`open`、`acquire`、`release`、`close` 以内核管道等待队列阻塞等待，不忙等。

## sys

- `obr.sys.status`：公共状态/错误码库，定义规范负 errno 值、`fromKernel`、`fromLegacy` 与面向用户的 `reason` 文本；`CrossDevice = -18`（`EXDEV`）用于跨 VFS/NAS、跨卷或跨后端 rename 的明确拒绝，禁止退化为复制后删除；`NoData = -61` 表示扩展属性等数据项不存在。
- `obr.sys.stdin`：无 home 的标准输入，`readInto` 直接读入调用方缓冲。
- `obr.sys.stdout`：无 home 的标准输出，复用缓冲输出桥，提供 `out`/`byte`/`text`/`fill`/`flush`。
- `obr.sys.stderr`：无 home 的无缓冲标准错误，提供 `write`/`line`/`flush`。
- `obr.sys.atomic`：`load`、`store` 的函数体在旁边的 `.obr`，是客程序也能写的 volatile 解引用。`cas`、`fetchAdd`、`fence` 按有没有 `-pie` 在编译期选择。内存序是 `Acquire`、`Release`、`SeqCst`。
- `obr.sys.entropy`：`take` 向熵源要一段八位组并收成字符串。`taken`、`flagged`、`marked` 把系统调用交回的个数原样返回。`block` 到 `fifth` 在交回够长时读出缓冲里对应的一个 64 位字。
- `obr.sys.flow`：`print`、`println`、`printBytes`、`flush`、`read`、`write`、`writeAll`、`writeText`、`lineOpen`、`lineClose`、`readLine` 与 `obr.sys.io` 对应，调用方不传 home。函数体在库里取 home，再交给 `obr.sys.io`。源码库。不要和 `obr.sys.print` 写同一个流。
- `obr.sys.io`：带缓冲和设备会话的流。`print`、`read`、`write`、`flush`、`lineOpen` 每次都把描述符 0 和 1 换成非阻塞的 `/dev/con`。运行时路径是 `/lib/obr.sys.io.zdll`。调用方写 `#DYN`，函数体不链进程序。同一程序用 `obr.sys.print` 和 `obr.sys.io` 写同一个流时，两份各有自己的 4096 八位组缓冲。
- `obr.sys.irq`：等一条中断线、按毫秒暂停、交出一颗核、取走等待、标记开关、拉高或放下、敲门铃，以及按偏移读写一个寄存器字。
- `obr.sys.math`：`abs`、`min`、`max`、`clamp` 各有 `int` 和 `long` 重载。函数体在旁边的 `math.obr`，是源码库，和程序一起编译。同签名函数体已经在时，编译器不再把这八个函数收成内建库展开。调用方不写 `#DYN`。
- `obr.sys.nas`：查看、打开、关闭、列目录、创建、删除和改名各用一次 `offer`。按句柄读取用 `carry`。官方库使用扩展口 2。客程序走 `obr.proc.proc`。
- `obr.sys.oct`：隔 8 位存放的八位组。`get`、`put`、`copy`、`zero`、`eq` 以及小端、大端的 16/32/64 位读写都在这里。运行时路径是 `/lib/obr.sys.oct.zdll`。调用方写 `#DYN`，函数体不链进程序。
- `obr.sys.os`：内核用的处理器指令。`schedule`、`yield`、`dwell`、`mmap`、`svc` 等调用处各变成一条同名 ZAP。客程序的系统调用在 `obr.proc.proc`。
- `obr.sys.print`：标准输出流。`out`、`byte`、`text`、`fill` 追加到库内最多 4096 个八位组的缓冲，`flush` 把剩下的字节写到描述符 1。运行时路径是 `/lib/obr.sys.print.zdll`。调用方写 `#DYN`，函数体不链进程序。
- `obr.sys.rand`：32 位线性同余。`seed` 设种子，`next` 取 0 到 4294967295，`below` 取 0 到 `bound - 1`。同一颗核心一份状态。种子 0 当成 1。
- `obr.sys.smp`：共享页上的 64 位原语。`ldAcquire`、`stRelease`、`cas`、`fetchAdd` 的地址是页内按 8 对齐的字节偏移。客程序执行即失败。

## term

- `obr.term.console`：`open` 以只写打开 `/dev/con`。`write` 把字符串写成八位组，一次最多 64 个。
- `obr.term.ctl`：`get`、`put` 读写控制台模式字。`claim`、`release` 占用或放开这一路控制台。系统调用 111 留在这一模块。
- `obr.term.drain`：`swap`、`flush` 改伪终端从端的模式字，请求号分别是 21507 和 21508。调用方自己打开设备。
- `obr.term.fg`：`front` 读伪终端从端的前台组号。`place` 把调用方给的组号写进去，请求号 21520。
- `obr.term.in`：`line` 读控制台的下一行，经服务 91。行已经在队列里就马上返回。没有更多输入是 `Status::End`。
- `obr.term.out`：`write` 写出一段。`println` 写一行并换行。`decimal`、`hex` 各写一行十进制或小写十六进制。
- `obr.term.pty`：`number` 读伪终端主端的 pts 号。`latch` 写锁。调用方自己打开设备。
- `obr.term.term`：`front` 读出一个文件描述符上的前台进程组。`seat` 把这个组设成调用方给出的进程组。
- `obr.term.termio`：无 home 的统一终端接口，`mode`/`setMode`、`size`、`path`、`foreground`/`setForeground`、`claim`/`release` 统一使用规范负 errno 状态。
- `obr.term.tty`：`path` 读出自己的控制终端路径，走系统调用 159。
- `obr.term.win`：`rows`、`cols` 读伪终端从端的行数和列数。`place` 写入这一对尺寸。`third`、`fourth` 读窗口缓冲里的后两个字。

## text

- `obr.text.base`：`text`、`read` 做 2 到 16 进制。`hex` 写两位十六进制。`b64`、`unb64` 做 Base64，解开时把八位组推进调用方的列表。
- `obr.text.bytes`：无 home 的安全字节层，`MaxBytes = 262144`；`size`/`encode`/`decode` 做严格 UTF-8 与 `array[long]` 互转，`toOctets`/`fromOctets` 做 0..255 标量一对一转换，错误统一为规范 `Invalid`/`TooBig`。
- `obr.text.cut`：`parts` 按调用方给出的分隔把一段正文切成 `array[string]`。分隔是空串时失败。
- `obr.text.escape`：无 home 的共享反斜杠转义解析与 UTF-8 标量编码/校验入口，供 echo/printf 等命令复用。
- `obr.text.fmt`：无状态的整数和字符串格式化。`dec`、`hex`、`bin`、`pad`、`text`、`format` 和程序一起编译，不编 `.zdll`。
- `obr.text.find`：`at` 在一段正文里找另一段从哪一个标量开始。找到则返回从 0 起的下标。
- `obr.text.hash`：`mix` 是 djb2。从 5381 起按 `hash * 33 + 码点` 对 4294967296 取余。
- `obr.text.hex`：`parse` 把十六进制字符串收成非负 `long`。`text` 把非负 `long` 写成十六进制。十进制在 `obr.text.num`。
- `obr.text.json`：`parse` 解析一份 JSON 文本，成功返回 1，树留到下一次 `parse`。语言没有 JSON 类型。接受对象、数组、字符串、整数、`true`、`false`、`null`。
- `obr.text.lead`：`rest` 在正文以前缀开头时，交回前缀后面的标量。
- `obr.text.line`：一行编辑。状态由调用方提供。`editFeed` 送入一个八位组并返回继续、提交、Ctrl-D、Ctrl-C、Ctrl-L 或制表符。运行时路径是 `/lib/obr.text.line.zdll`。调用方写 `#DYN`，函数体不链进程序。
- `obr.text.num`：`parse` 把十进制字符串收成有符号 `long`。`text` 把 `long` 写成十进制字符串。
- `obr.text.number`：无 home 的公共数值解析/格式化层，统一使用规范负状态：`parseInteger`/`parseDecimal`/`parseFloat` 解析整数与基础十进制浮点，`integer`/`format`/`pad`/`formatFloat` 做进制、宽度、填充、对齐、符号、前缀、精度和定点浮点格式化，支持最小 `long` 与 `printf` 所需整数样式。
- `obr.text.swap`：`once` 把正文里第一处要换的标量换成另一段。`all` 换每一处不重叠的匹配。
- `obr.text.tail`：`rest` 在正文以后缀结尾时，交回后缀前面的标量。
- `obr.text.text`：计数字符串与 `string` 的 UTF-8 互转。`same` 按码点比较，`span` 是 UTF-8 八位组数，`encode`、`decode`、`from`、`put` 在标量和八位组之间搬。整段计数字符串最长 8192。
- `obr.text.words`：`split` 按空白把一行拆成 `array[string]`。`quote`、`squote`、`quotes` 认成对的引号。`join` 把若干段接成一个字符串。
- `obr.text.width`：Unicode 14 终端显示宽度数据与辅助入口，`scalar` 返回 0/1/2 列宽，`tab` 推进到下一个八列制表位，`text` 返回整段显示宽度；纯函数、无 home。

## time

- `obr.time.calendar`：无 home 的纯公历/ISO 日期时间换算层，提供 `DateTime`、闰年/月天数、秒/毫秒与 civil 字段互换、星期/年内序号、`formatIso`/`formatIsoMillis`/`parseIso`（支持显式 `Z`/`±HH:MM` 偏移）；不读取本地时区。
- `obr.time.zone`：无 home 的 IANA TZif 时区库，`load`/`loadPath` 读取 TZif v1/v2/v3 数据，`query`/`offsetAt`/`isDstAt`/`abbreviationAt`/`lookup`/`version` 按 epoch 秒查询偏移、DST 与缩写，支持 POSIX TZ footer；不处理闰秒与 TZif v4。
- `obr.time.stamp`：无 home 的统一时间接口，`realtime` 返回秒+纳秒 `Instant`，`monotonic` 返回毫秒，`sleep`/`sleepMilliseconds` 睡眠并使用规范负 errno 状态。
- `obr.time.beat`：`ticks`、`system`、`children`、`childsystem` 各读 times 缓冲里的一个 64 位字。它只读这一次的计数。
- `obr.time.clock`：`now` 读调度时钟的毫秒。`scale` 读多少个 `now` 单位合成一秒。
- `obr.time.tick`：`seconds`、`nanos` 只读时钟缓冲里的秒和纳秒，走系统调用 91。
- `obr.time.times`：`read` 一次读出 times 缓冲里的四个字，走系统调用 94。
- `obr.time.usage`：`take` 以及随后的各个字入口，按 `who` 读这一次资源用量。
- `obr.time.when`：`seconds`、`fraction` 读时钟的整秒和剩余纳秒，走系统调用 91。

## 流与终端回归

真实客机已用 `node Toolchain/process-enumeration.test.mjs` 验收 `obr.fs.stream.writeBytes` 的成功路径：输出包含 `PROCESS_WRITE_BYTES_OK`，并以 `PROCESS_ASYNC_SIGNAL_OK` 验证服务 79 的 PTY 信号投递；进程结果为 0，最终标记是 `PROCESS_ENUMERATION_OK`。本次输出保存在 `dev/tmp/process-enumeration-writebytes-fixed.log`。

原生回归使用以下命令，它们不能代替上面的真实客机验收：

```bash
node Toolchain/binary-file-native.test.mjs
node Toolchain/public-stdlib.test.mjs
node Toolchain/stream-bytes-stdlib.test.mjs
node Toolchain/termio-native.test.mjs
node Toolchain/blocking-io-contract.test.mjs
node Toolchain/process-enumeration-native.test.mjs
node Toolchain/text-public-stdlib.test.mjs
node Toolchain/fs-handle-stdlib.test.mjs
node Toolchain/time-calendar-zone.test.mjs
node Toolchain/public-stdlib-guest.test.mjs
```

`obr.fs.binary`、`obr.fs.attr`、`obr.fs.directory`、`obr.fs.watch`、`obr.term.termio` 的真实客机探针已由 `Toolchain/public-stdlib-guest.test.mjs` 覆盖；跨模块头文件常量求值问题已由编译器两阶段登记/按需求值修复，并由 `Toolchain/library-const-eval.test.mjs` 回归。`binary.mr` 已显式 `import obr.fs.stream;`，独立导入 `obr.fs.binary` 可编译。保留的旧 headless 主机包若早于 ZNP2 statx/xattr，探针只在临时副本补透传，不修改 `dev/` 既有交付物。
