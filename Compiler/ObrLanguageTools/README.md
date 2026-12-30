# Obr Language Tools · ZerOS

面向 VS Code 和 Cursor 的 Obr / ModuleR 语言服务，支持 `.obr`、`.mr` 和 `.zap`。扩展 ID 为 `kitepromiss.objective-r-file-support`。

## 安装和使用

在本目录执行 `npm run package`（需要 Node.js 和 `@vscode/vsce` 的 `vsce` 命令），从目标编辑器的扩展面板选择 **Install from VSIX...** 安装生成的文件。如果已打开的窗口没有刷新，运行 **Developer: Reload Window**。

- 输入 `import obr.` 查看模块，`obr::proc::` 查看函数，`对象.` 查看字段、方法或集合操作。明确写出标准库限定名而尚未导入时，带“自动导入”的候选会插入 import。
- 函数补全支持参数占位和签名提示。悬浮显示声明、头注释、所属类型或命名空间和源位置。F12 跳到声明，Ctrl+Shift+O 打开大纲。Ctrl+F12 按需查找同名实现、清单列出的同目录实现和同目录已打开的源文件，不全仓搜索函数体。
- 对 `.lib`、`.zdll`、`.zlo`、`.zla` 或无扩展名程序使用 **Obr: 查看程序映像**。只在请求预览时解码，不自动接管文件、切换标签或扫描资源管理器。支持 ZPB1、ZNB1、ZLO1、ZLA1。

## 语言支持范围

语法高亮、容错解析、作用域解析、补全、悬浮、签名提示、定义跳转、大纲和语义着色覆盖当前 Obr 语言表面：

- 类型与字面量：`byte`、`short`、`int`、`long`、`ushort`、`uint`、`ulong`、`usize`/`isize`、`float`、`double`、`float32`、`long double`、`boolean`、`char`、`string`、`void`；任意层指针 `T*`/`T**`/`T***`、`const T*`、`const volatile T*`、`const T**`；字面量后缀 `U`/`L`/`UL`/`LU`/`ULL` 与 `F32`/`LD`、科学计数法。
- 声明与名称解析：`namespace` 嵌套/重复打开、`using ns::name;`、`using namespace ns;`、`using Alias = Type;` 类型别名（含链、命名空间别名与泛型基名）、`public`/`private`/`export`/`async`/`static`、泛型参数与约束、`@Packed`/`@Fails`/`@Overwrite`/`@Destruct`/`@Friend`/`@Callfun` 注解。
- 值类型与构造：内联定长数组 `array[T, N]`、堆集合 `array`/`list`/`set`/`map`、切片 `span[T]`、`tuple[T1, T2, ...]` 与 `(a, b)` 字面量/常量下标/`var (a, b, ...) = expr;` 解构、`Option[T]`/`Result[T, E]`（`some`/`none`/`ok`/`err`、`Type::Variant`、`isSome`/`isNone`/`isOk`/`isErr`/`unwrap`/`unwrapOr`/`unwrapErr`/`unwrapErrOr`）、`complex[T]`（`re`/`im`/`conj`/`real`/`imag`）、`fixed[F]`（`fromRaw`/`raw`）、`vector[T, N]`。
- 调用、控制与失败值：`fn(...)`/`@Fails fn(...)`/`closure(...)`/`@Fails closure(...)`、`lambda(...)`、绑定方法 `&obj.method`、`async`/`await`、`defer`/`assert`/`panic`、`try`/`catch (fail e)`/`throw`、`?` 传播、`switch`/`case`/`default`/`fallthrough`、`for-in`、`out`/`ref`。
- 预处理与内嵌：`#VERSION 1|2`、`#LINK`、`#DYN`、`__zap__ { ... }` ZAP 块；`memory::*` 指令/显式堆声明（`memory::alloc`/`free` 等）提供只读兜底文档，已导入的库头仍优先使用工作区 `.mr` 原文。

语法定义在 `syntaxes/obr.tmLanguage.json`（ModuleR 复用 `source.obr`，ZAP 块嵌入 `source.zap`）。文本高亮负责任务关键字/类型/声明/注解/数字后缀/元组/类型构造/指针等；语义着色进一步标注类型别名、泛型参数、解构变量、命名空间、内建方法、枚举值与函数/方法调用。容错解析不会把新语法误判为错误，也不会因新类型/别名/命名空间而丢失作用域成员。

## 性能与诊断边界

不在编辑器启动时预读整个源码树。首次打开 Obr 文件时，只收集当前工作区的 `.mr` 路径；内容按实际导入和限定名查询加载。不同工作区各有自己的目录表。支持扁平、点路径、传递与星号导入；同名候选无法区分时请配置 `objectiveR.includePaths`。模块移动或外部目录发生变化后可执行 **Obr: 刷新模块目录**。

行分词缓存保存跨行注释、字符串和内嵌汇编状态。编辑时仅发送变更范围；在工作线程重分词至状态稳定，按需重建当前文档的符号和作用域。补全、悬浮、参数提示和视口语义着色共享版本快照。符号解析是容错分析，不等价于完整的编译器类型推导。

键入时只报告能定位的结构问题：括号配对、字面量/注释/指令、非法或错位注解、元组解构（至少两个变量、不重复、缺 `=`/右侧/分号）、字段/using/局部声明缺分号、`using`/`namespace` 非法位置等。不用正则猜测重名、未定义函数、缺少 import 或链接错误。

保存 `.obr` 时，受信任工作区会做单翻译单元检查：优先调用新版 `obrc --lint --diagnostic-format=json <file> ...`，解析 `diagnostics[]` 的 `code`、`severity`（error/warning）、`message`、`file`、`line`、`column`、`help`、`stage` 并映射为编辑器诊断；若旧版 `obrc` 不认识 `--lint`/`--diagnostic-format` 参数或输出不是可解析的 lint JSON，则自动回退到旧的 `obrc --legacy -c -S <file> ... -o unit.zlo` 文本诊断路径。两条路径都不链接也不生成最终机器码，临时对象在检查后删除；不自动编译 `bad-*.obr` 反例。**Obr: 检查当前文件** 也可手动检查有磁盘路径但尚未保存的 `.obr` 快照。`.mr` 不作为独立程序编译。

编译器返回的错误只有在包含当前文件名和有效行号/列号时才画线；头文件错误、环境问题、越界位置和无位置消息请看 **Obr: 查看语言服务日志**。没有可靠位置的 JSON/文本诊断不会落到其它文件或首行。编辑、关闭或依赖变更会取消旧检查。单文件检查不能替代真实构建。

常用设置：`objectiveR.compiler.path`（默认工作区 `Compiler/ObrCompiler/obrc`，Windows 为 `obrc.exe`）、`objectiveR.includePaths`、`objectiveR.diagnostics.compiler`、`objectiveR.diagnostics.structural`、`objectiveR.diagnostics.delay`、`objectiveR.completion.enable`、`objectiveR.semanticHighlighting.enable`。

## 开发

- `npm test`：语法 grammar 校验、解析、作用域、依赖失效、异步版本、新语言特性悬浮/补全/签名/大纲/语义着色/结构负例，以及编译器 JSON lint 与旧文本回退双路径（含 mock 与真实 obrc）。仓库没有 obrc 时只跳过真实编译用例。
- `npm run bench`：只读扫描仓库的非反例源码，使用真实 shell 源文件测工作线程消息往返。结果不包含编辑器绘制、目录查找或外部编译时间，不是相对旧版的加速比。
- `node test/run-host.mjs`：在一次性用户目录里运行真实扩展宿主测试。Windows 默认使用系统安装的 Cursor，可用 `OBR_TEST_EDITOR` 指定编辑器可执行文件。

语言服务、编辑器适配和诊断管线在 `src/`。程序映像解码器在 `codecs/`，文件图标与主题在 `icons/` 和 `theme.json`。开发和打包使用同一份资源，生成的 VSIX 可独立安装。
