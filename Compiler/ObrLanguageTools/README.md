# Obr Language Tools · ZerOS

面向 VS Code 和 Cursor 的 Obr / ModuleR 语言服务，支持 `.obr`、`.mr` 和 `.zap`。扩展 ID 为 `kitepromiss.objective-r-file-support`。

## 安装和使用

在本目录执行 `npm run package`（需要 Node.js 和 `@vscode/vsce` 的 `vsce` 命令），从目标编辑器的扩展面板选择 **Install from VSIX...** 安装生成的文件。如果已打开的窗口没有刷新，运行 **Developer: Reload Window**。

- 输入 `import obr.` 查看模块，`obr::proc::` 查看函数，`对象.` 查看字段、方法或集合操作。明确写出标准库限定名而尚未导入时，带“自动导入”的候选会插入 import。
- 函数补全支持参数占位和签名提示。悬浮显示声明、头注释、所属类型或命名空间和源位置。F12 跳到声明，Ctrl+Shift+O 打开大纲。Ctrl+F12 按需查找同名实现、清单列出的同目录实现和同目录已打开的源文件，不全仓搜索函数体。
- 对 `.lib`、`.zdll`、`.zlo`、`.zla` 或无扩展名程序使用 **Obr: 查看程序映像**。只在请求预览时解码，不自动接管文件、切换标签或扫描资源管理器。支持 ZPB1、ZNB1、ZLO1、ZLA1。

## 性能与诊断边界

不在编辑器启动时预读整个源码树。首次打开 Obr 文件时，只收集当前工作区的 `.mr` 路径；内容按实际导入和限定名查询加载。不同工作区各有自己的目录表。支持扁平、点路径、传递与星号导入；同名候选无法区分时请配置 `objectiveR.includePaths`。模块移动或外部目录发生变化后可执行 **Obr: 刷新模块目录**。

行分词缓存保存跨行注释、字符串和内嵌汇编状态。编辑时仅发送变更范围；在工作线程重分词至状态稳定，按需重建当前文档的符号和作用域。补全、悬浮、参数提示和视口语义着色共享版本快照。符号解析是容错分析，不等价于完整的编译器类型推导。

键入时只报告能定位的结构问题。不用正则猜测重名、未定义函数、缺少 import 或链接错误。保存 `.obr` 时，受信任工作区可调用 `obrc -c -S` 做单翻译单元检查，既不链接也不生成机器码；临时对象在检查后删除。不自动编译 `bad-*.obr` 反例。**Obr: 检查当前文件** 也可手动检查有磁盘路径但尚未保存的 `.obr` 快照。`.mr` 不作为独立程序编译。

编译器返回的错误只有在包含当前文件名和有效行号时才画线。旧版编译器的不带位置消息、头文件错误、模块歧义和环境问题请看 **Obr: 查看语言服务日志**。编辑、关闭或依赖变更会取消旧检查。单文件检查不能替代真实构建。

常用设置：`objectiveR.compiler.path`（默认工作区 `Compiler/ObrCompiler/obrc` 或 `.exe`）、`objectiveR.includePaths`、`objectiveR.diagnostics.compiler`、`objectiveR.diagnostics.structural`、`objectiveR.diagnostics.delay`、`objectiveR.completion.enable`、`objectiveR.semanticHighlighting.enable`。

## 开发

- `npm test`：解析、作用域、依赖失效、异步版本与编译器适配。仓库没有 obrc 时只跳过真实编译用例。
- `npm run bench`：只读扫描仓库的非反例源码，使用真实 shell 源文件测工作线程消息往返。结果不包含编辑器绘制、目录查找或外部编译时间，不是相对旧版的加速比。
- `node test/run-host.mjs`：在一次性用户目录里运行真实扩展宿主测试。Windows 默认使用系统安装的 Cursor，可用 `OBR_TEST_EDITOR` 指定编辑器可执行文件。

语言服务、编辑器适配和诊断管线在 `src/`。程序映像解码器在 `codecs/`，文件图标与主题在 `icons/` 和 `theme.json`。开发和打包使用同一份资源，生成的 VSIX 可独立安装。
