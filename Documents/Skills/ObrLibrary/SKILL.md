---
name: obr-library
description: >-
  查阅 Obr 标准库的公开入口、字节和时间单位、模块导入与链接方式。
  写或审查 import obr、#DYN、星号导入或 lib/obr 下的模块时先读本技能。
---

# Obr 标准库

以 [`Compiler/ObrCompiler/lib/obr/`](../../../Compiler/ObrCompiler/lib/obr/) 的 `.mr` 为签名和失败约定，以对应 `.manifest` 为链接输入。下面按用途选入口，不维护固定模块总数。语言语法见 [ObrLanguage](../ObrLanguage/SKILL.md)，链接决策见[库模块规则](../../Rules/lib-module-link.mdc)。

## 导入和链接

- `import obr.text.num;` 解析 `obr/text/num.mr`；`import obr.input;` 解析 `obr/input.mr`。不写 `.mr`。导入名和函数限定名不必相同，例如 `import obr.fs.stream;` 后用 `obr::stream::open`。`import obr.sys;` 不是 `obr.sys.*` 的简写，也不代表组内任何模块。
- `import obr.stat.*;` 只展开搜索路径 `obr/stat/` 内的直接 `.mr` 文件，按模块名排序；子目录不递归。点名和星号重合时仅导入一次。星号只能出现在末尾，不能写 `import *;`。空展开报错。包含平台头的标准库需在编译时通过 `-I` 提供相应硬件头目录，如 `ZerOS-PRO/Hardware/Memory`。
- `impl` 路径相对于清单，列出的实现参加编译；不凭同名 `.obr` 猜测实现。共享库清单 `zdll` 不含 `impl`，调用共享实现的源文件加 `#DYN`。`#DYN` 不会把已解析的源码实现改成动态导入，也不代替发布或安装库。应用按模块名解析 `/lib/<模块名>.zdll`。
- `obr.sys.print`、`obr.sys.io`、`obr.sys.oct`、`obr.fs.path`、`obr.text.line` 的清单声明共享库；`obr.input`、`obr.input.layout`、`obr.term.key`、`obr.keymap`、`obr.clipboard`、`obr.ime` 同样声明共享库。普通 `import obr.proc.exit;` 则走其 `impl`，即使默认构建也发布同名动态库。
- 可先按[编译器指南](../../../Compiler/ObrCompiler/docs/CLI.md#标准库的静态和动态导入)的两个最小例子核对静态和动态依赖。

## 单位、错误和绑定

- ZCP3 地址、缓冲区容量、文件偏移和读写计数按**字节**。`string` 保存 Unicode 标量；`obr::text::span(text)` 给出 UTF-8 字节数，不能用字符数代替。终端行列以字符格为单位，像素尺寸和显示列宽是另外的概念。
- 推荐使用标注 `obr.sys.status` 的公开接口。`@Fails` 用 `try` / `catch` 或传播机制处理；返回 `long` 的接口可能返回负 errno、非负计数或 0 状态，按相应声明解释，不把短读、EOF 或短写混成错误。仍有少量窄接口使用各自的枚举。
- 用户态调用由入口块提供进程绑定；公开包装器处理 ZKABI2 请求。新应用不传 `home`、不拼旧服务号、也不自行选择宿主设备槽。`obr.abi.core` 是库实现的传输层，监督端的 `obr.sys.os`、`obr.sys.nas` 和 `obr.sys.smp` 不替代公共用户态接口。入口绑定详见 [ZCP3 入口 ABI](../../../Compiler/ObrCompiler/docs/Zcp3Entry.md)。

## 标准流和终端

| 模块 | 用途 |
| --- | --- |
| `obr.sys.stdin` | `readInto` 从继承的标准输入顺序读入调用方的字节缓冲。 |
| `obr.sys.stdout` | `out`、`byte`、`text`、`fill`、`flush`；源码包装器调用动态的 `obr.sys.print`。继承的描述符用于重定向；`text` 不补换行。 |
| `obr.sys.stderr` | `write`、`line` 写继承的标准错误，无缓冲；成功结果是字节数，`flush` 返回 0。 |
| `obr.sys.io`、`obr.sys.flow` | 偏移字节 I/O、行读取状态和缓冲输出。`flow` 是源码包装器，依赖动态的 `io`。`read`/`write` 的显式偏移不改变顺序流游标，`lineOpen` 的读状态由 `lineClose` 释放。`io` 的标准输出经 `stdout` 共享 `print` 的缓冲。 |
| `obr.term.termio` | `mode` / `setMode`、`size`、`isTerminal`、`pathOf` / `path`、`foreground` / `setForeground`。调用者串行更新同一终端的属性，尺寸是行和列。 |
| `obr.term.in`、`obr.term.out` | 便捷的 UTF-8 行输入和文本输出。`obr::in::line` 去掉 LF 或 CRLF，最多 8192 字节；超长行排空后报告 `Argument`。 |
| `obr.term.activity`、`obr.text.line` | `activity` 以调用方状态在前台 PTY 上绘制并恢复活动覆盖层；`line` 使用调用方提供的已对齐、已归零的 128 字节状态区，光标和容量以 UTF-8 字节计。 |

输入设备处理与终端策略分开：`obr.input` / `obr.input.layout` 处理输入协议；`obr.keymap` / `obr.term.key` 处理键映射和终端键；`obr.clipboard` 操作获授权的文本剪贴板；`obr.ime` 提供输入法协议。普通命令从继承的流读写；终端或设备消费者按相应 `.mr` 建立绑定。

## 文件、路径和元数据

| 模块 | 用途 |
| --- | --- |
| `obr.fs.stream` | 阻塞字节流。`open`、`readInto`、`writeFrom`、`writeAll`、`seek`、`close`。`writeAll` 返回写入总字节数；`readBytes` 返回实际字节数组，EOF 为空，`writeBytes` 处理短写。安全数组接口的元素为 0..255。 |
| `obr.fs.binary` | `read`、`write`、`append`、`copy` 处理路径上的二进制内容，包含 NUL 和非 UTF-8；读取超过 262144 字节报 `TooBig`，复制使用分块并拒绝同一文件。 |
| `obr.fs.directory`、`obr.fs.info` | `list` / `names` 枚举一层；`obr::info::stat(path)` 统一读取种类、字节长度、12 位模式、属主、设备号、对象标识、链接数、时间与上下文。`access`、`modify`、`change` 是 Unix 毫秒，未知时间保留 `-1`。不要按旧 stat/lstat 缓冲偏移解析。 |
| `obr.fs.ops` | 建目录、删除、改名、权限和属主、时间、当前目录。`makeDirectories` 逐层创建，不改已有目录；`.`、`..` 按路径顺序处理。`setTimes(path, access, modify)` 接收一对 Unix 毫秒，不创建或截断文件。跨设备改名返回 `CrossDevice`，调用者不能把它静默改成复制加删除。 |
| `obr.fs.handle` | `pipe`、`dup` / `dup2` / `dup3`、`setCloexec`、`fstat`、`fchmod`、`fchown`。对已有描述符取元数据用 `fstat`，不要重复按路径打开。 |
| `obr.fs.attr`、`obr.fs.watch` | 安全上下文与扩展属性、路径事件序列和轮询。`getBytes` / `setBytes` 支持至多 4096 字节的二进制属性值；`names` 解码 NUL 分隔的 UTF-8 名称。缺失数据项是 `NoData`。 |
| `obr.fs.path` | `norm(cwd, cwdLen, rel, relLen, dest, scratch, outLen)` 只做词法路径规整，不访问文件系统。目标和临时区由调用者提供，各需至少 8192 字节；长度超限返回 7。 |

已有 `obr.stat` 单字段包装器以各自 `.mr` 为准。新代码优先取 `obr.fs.info` 的记录；逻辑长度不能代替物理分配量。`obr.stat.blocks` 的接口约定按实际分配的 **512 字节块**计数；完整查询仍需按下文的联调要求验证。

## 参数、进程、内存和时间

- `obr.env.cli` 解析 `main` 的 `argv`，如 `at`、`has`、`value`、`number`、`rest`。`obr.env.env` 提供 `get`、`set`、`clear`、`names` 和 `number`，使用该模块的 `Status` 约定。当前目录使用 `obr.fs.ops` 的 `cwd` / `chdir`。
- `obr.proc.process` 是高层接口：`identify`、`spawn`、`run`、`exec`、`wait` 和信号/会话操作。底层 `obr.proc.proc` 声明的是 `launch`、`reap`、`terminate`。`reap` 的 deadline 是单调时钟的绝对纳秒，0 表示不设超时。`obr.proc.exit` 的 `once(code)` 先冲洗 stdout；冲洗失败会返回负状态，不提交退出。
- `obr.proc.job` 持有子任务、控制对象和 PTY 流，必须保留 `Job` 直到停止和回收；受限启动权限及 I/O 生命周期见对应头文件。`obr.sync.lock` 提供基于等待队列的阻塞互斥锁。
- `obr.mem.heap` 的 `alloc(bytes)` 是进程私有匿名映射，失败返回 0；`free(address, bytes)` 使用原始地址和大小。`obr.mem.arena` 是调用方拥有的显式暂存区，有 `checkpoint`、`reset`、`finish`。独立 `import memory;` 的 `alloc` / `free` 则使用编译器堆的显式块，`free` 不接收长度；不回收自动对象，这对接口不能用于 `-shared`。`obr.proc.pages` 的 `total` / `free` 返回字节，`obr.proc.span` 的 `octets` 返回页大小（字节）。
- `obr.time.stamp` 的 `realtime` 返回 Unix `seconds` 和 `nanos`，`monotonic` 返回毫秒；`sleep` 接收秒和纳秒，`sleepMilliseconds` 接收毫秒。`obr.time.calendar` 做公历与 ISO 日期纯转换；`obr.time.zone` 对 TZif 时区按 Unix 秒查询偏移。

### 仍需同批客机验证的查询

卷用量/节点计数、实际分配块、完整进程记录、审计和会话记录、资源限制、线程亲和性对应 ZKABI2 104–109。`obr.proc.nodes`、`obr.stat.blocks`、`obr.proc.process` / `obr.proc.live`、`obr.audit.audit` / `obr.audit.wtmp` / `obr.proc.session`、`obr.proc.limit`、`obr.proc.bind` 的存在或成功编译不代表当前客机已提供这些结果。调用必须按 `.mr` 处理不支持、权限拒绝和记录失效；不能把失败当成零样本。`obr.proc.live` 的逐字段调用不共享快照；需要完整记录时用 `obr::process::at(index)` 单次读取。`ProcessInfo.core` 为 `-1` 表示未驻留或不可披露，SDK 的退出待收割状态为 `5`。

## 文本与设备

- 数字和格式化使用 `obr.text.number`、`obr.text.fmt` 或 `obr.text.num`。UTF-8 安全数组转换用 `obr.text.bytes`，调用方自管缓冲的逐字节处理用 `obr.text.text`。`obr.sys.oct` 的地址、索引和长度均按连续字节计，支持有界 span 和大小端 16/32/64 位读写。
- `obr.text.width` 返回终端显示列宽；`obr.text.escape` 处理反斜杠转义，`obr.text.sse` 用调用方状态解析 SSE 流。其余查找、拆分、进制及文本工具按相应 `.mr` 选用。
- `import obr.drv;` 后使用 `obr::drv::bind(endpoint, rights)`：端点是进程可见的授权编号，成功返回描述符，随后以字节地址和字节数 `receive` / `send`，完成后 `close`。端点、权限、容量查 `obr.drv` 头，不使用物理槽号或旧服务号。
- `obr.gpu` 的 `dispatch` / `reduce` 处理小端 u32 元素，`count` 是元素数，缓冲地址按字节且目标不得与源重叠。绘图接口见 `obr.gpu` 与 `obr.draw.ui` 的声明头。

## 离线复验

从仓库根执行下列独立检查，覆盖模块导入、公共文本、字节流、终端和时间类型。带客机服务的用例须另用隔离客根运行。

```sh
node Toolchain/library-const-eval.test.mjs
node Toolchain/public-stdlib.test.mjs
node Toolchain/stream-bytes-stdlib.test.mjs
node Toolchain/termio-native.test.mjs
node Toolchain/text-public-stdlib.test.mjs
node Toolchain/time-calendar-zone.test.mjs
```

文档模块名和已移除引用的复查见[引用扫描](ReferenceAudit.md)。
