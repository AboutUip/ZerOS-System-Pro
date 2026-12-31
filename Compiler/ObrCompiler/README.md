# Obr 编译器

## 产品化 CLI / 诊断 / Lint

编译器对外接口已通过独立支持/缓冲层（`src/support/`）产品化，旧后端与旧参数保持兼容：

- [docs/CLI.md](docs/CLI.md)：正式调用语法（EBNF）、全部选项/别名/冲突/退出码、stdout/stderr/文件契约与示例。
- [docs/Diagnostics.md](docs/Diagnostics.md)：人类兼容诊断、`--diagnostic-format=json` 诊断 schema、`--progress`/`--log-level`/`--timings` schema、稳定错误码表与 `--explain` 查询。
- [docs/Lint.md](docs/Lint.md)：`--lint`/`--check` 模式、退出码与 `LINT001`–`LINT004` 规则。

机器可读查询：`obrc --capabilities`、`obrc --print-options`、`obrc --version`、`obrc --list-rules`、`obrc --explain CODE`；帮助：`obrc --help`。

## 源码布局

编译器按独立子项目管理：类声明进头文件，实现按任务域分文件，单一职责、单一任务一文件（组）。

| 目录 / 文件 | 任务域 |
|---|---|
| `src/obrc.cpp` | 驱动入口（命令行、编译流水线调度） |
| `src/Lexer.{hpp,cpp}`、`src/token/Token.hpp` | 词法：Token 表与扫描 |
| `src/Parser.hpp`、`src/parse/ParserImpl.hpp` + `Parser{Core,Type,Decl,Stmt,Expr}.cpp` | 语法：`Parser` 类声明在 `ParserImpl.hpp`；Core=词流与前瞻决策、Type=类型语法、Decl=顶层与类/接口/结构体/枚举声明、Stmt=语句、Expr=表达式 |
| `src/Sema.{hpp,cpp}`、`src/sema/Checker.hpp` + `Checker{Core,Scope,Const,Type,Value,Complex,Decl,Generic,Stmt,Expr,Atomic,Fn}.cpp` | 语义：`Checker` 类声明在 `Checker.hpp`；Core=驱动与作用域、Scope=namespace/using 索引与非限定名/类型规范化、Const=常量折叠、Type=类型解析与布局、Value=tuple/Option/Result 合成类型布局、构造与方法检查及内部值方法助手、Complex=complex/fixed/vector 构造、方法、赋值与 complex 助手生成、Decl=声明/可见性/析构/失败校验、Generic=泛型单态化、Stmt/Expr=语句与表达式检查、Atomic=obr::atomic / memory::fence 调用的编译期校验（M-E）、Fn=函数指针类型文本与 `&函数名`/间接调用的检查（M-F） |
| `src/type/` | 类型模型（TypeKind、类型工具）与 `Alias.cpp` 类型别名展开（`using Alias = Type;`，combine 前替换为真实目标类型） |
| `src/intrinsic/` | 内建函数与操作码表 |
| `src/codegen/Generator.hpp` + `Generate/Emit/Fold/Peephole/Runtime/Collect/Inline/Math/Font.cpp` | 代码生成：`Generator` 类声明在 `Generator.hpp`；Generate=程序入口与 main、Emit=印行与帧基址、Fold=常量指针收绝对地址、Peephole=窥孔优化、Runtime=字符串运行时、Collect=集合堆运行时与例程发射、Inline=单次/小函数展开、Math=内建库调用发射、Font=`obr.draw.font` 收成 |
| `src/codegen/Lower{Util,Dtor,Fail,Flow,Struct,Span,String,Call,Expr,Stmt,Atomic,Fn}.cpp` | 语句/表达式降级的任务域拆分：Util=寻址、Dtor=析构记录链与清扫、Fail=失败通道、Flow=defer 合成记录与清扫桩 / assert / panic 停机（M-H）、Struct=结构体值语义与 M-G packed/union 的字节精确拷贝（含批次 3A 元组/Option/Result 构造直写）、Span=`span[T]` 切片（构造/子切片直写、下标越界失败值、八位组密度元素读写，M-B）、String=字符串标量遍历与 `sub`（越界与下标同一条路，载荷用 `move`）、Call=派发调用、Expr=表达式（`gen`/`genCall` 等按任务域再拆成 genNew/genCast/genUnary/genUpdate/genAssign 等）、Stmt=语句（`emitStmt` 按语句域再拆成 emitStmtDecl/Switch/ForIn/While/For/Return/Try）、Atomic=atomic/fence 发射（M-E：cas/fetchAdd 信箱 84/85、fence 86）、Fn=函数指针取址/间接调用/空判定（M-F） |
| `src/codegen/Ui.cpp` + `UiLayout.hpp` + `Ui{Util,Layout,Value,Draw,State}.cpp` + `UiRoutine{Draw,State}.cpp` | UI 任务域（163/39/103/286/205/137/82/518/266 行）：Ui.cpp=调度（`emitUi` 按函数名分派、`emitUiRoutines` 按需求标志分派，只分派不收成）、UiLayout.hpp=例程单元槽位、UiUtil=共享辅助（uiKeep/uiDrop/uiPlant/uiAccel/uiChannel 等）、UiLayout=布局域调用点（pad/span/alignStart/alignCenter/alignEnd/align/advance/textWidth/title/below/hit）、UiValue=数值/颜色域（lerp/ease/rgb/meter）、UiDraw=绘制控件域（shape/bar/glyph/text/clear/clip/unclip/shift/present）、UiState=状态/输入域（save/translate/restore/frame/key/enter/query/shadow/noshadow）、UiRoutineDraw/State=运行时例程族发射（uichan/uiink/uibox/uimeter/uibar/uiglyph/uitext/uipass；uiclip/uiclear/uikey/uienter/uisave/uitranslate/uirestore/uiframe/uifault） |
| `tools/` | 拆分与度量脚本：`method-meter.mjs`（方法行数盘点，>200 行方法即退出码 1，可作门禁；带防重跑护栏 + 首次运行写本地 `pristine/` 原始输入备份（`pristine/` 是本地备份，不交付））、`golden-check.mjs`（`examples/` 编译产物逐字节门禁，与本地 `tools/golden/examples-sha256.json` 比对；基线用 `--write` 生成，不交付）、`panic-exit-probe.mjs`（panic 的两种退出口径探针：裸映像 halt + `rax = -1`、guest `-pie` 写 fd 2 后服务 28 退出码 255）、`split-ui.mjs`/`split-methods.mjs`（巨型方法拆分的一次性结构重构脚本，方法体逐字搬移，已拆过的单元自动跳过） |
| `src/zcp3/` | ZCP3/ZBIN 后端：`Zcp3Util`（布局/标量转换/运行时助手）、`Zcp3Expr/Stmt/Lang/Pointer/Memory/Block/Transcode/Platform` 与批次 3B 的 `Zcp3Fixed`（定点 64/128 位算术、缩放与浮点转换助手）、`Zcp3Vector`（向量构造/下标/元素级运算及 `vector` 块指令路径）、`Zcp3Optimizer`（函数可达性剪枝与局部指令优化） |
| `src/image/` | 映像写出（ZAP 文本、原生映像、调试信息） |

约束：巨型单文件视为结构缺陷；任何单一方法 >200 行视为结构缺陷（`tools/method-meter.mjs` 度量：剥离注释与字符串后大括号配对量行跨度，门禁退出码非 0 即仍有超长方法）；新增任务域先建文件组再落代码；方法体跨文件须在头文件声明，嵌套类型返回值写全限定（如 `Parser::ParsedType`）。

本目录是宿主编译器 `obrc`。编辑器扩展见 [Obr Language Tools](../ObrLanguageTools/README.md)。

语法规则写在 `Documents/Skills/ObrLanguage/SKILL.md`。Cursor / VS Code / Qoder 等通过各自的本地链接读到同一份；需要时在 `Toolchain` 执行 `npm run skills:sync -- --ide <名字>`。改语言表面时，编译器、该技能和本文一起改。

## 构建

唯一构建入口是本目录；ISO 安装盘在 `Compiler/Installer`，和编译器构建分开：

```powershell
# Windows
powershell -ExecutionPolicy Bypass -File Compiler/ObrCompiler/build.ps1
```

```bash
# Linux / WSL
./Compiler/ObrCompiler/build.sh
```

需要 CMake 3.25+、Ninja、C++20；Windows 用 MinGW-w64 的 `c++.exe`。产物按 Vite 的约定写到本目录的 `obrc.exe`（Linux 是 `obrc`）。`build.ps1` / `build.sh` 支持 `-Clean` / `--clean`、`-Fresh` / `--fresh`、`-NoTest` / `--no-test`；默认跑 `ctest`（当前 15 项，包含 `native-encode-check`、`protocol-constants-check`、`zbin-container-check`、`zcp3-codec-check`、`zbin-emitter-check`、`zcp3-tool-check`、`zbin-tool-check`、`zcp3-obr-check` 及原有 `obrc/zlo/zla/object/module/loop-counter` 冒烟）。也可以直接用 `CMakePresets.json` 里的 `windows-mingw` / `linux-gcc` 预设。

独立编译只作为排障手段：必须用 `g++`，不能只用 `gcc`（默认不链接 `libstdc++`），也不能写 `g++ src/*.cpp`（只覆盖顶层 4 个文件，漏掉子目录 47 个）。完整源文件清单以 `CMakeLists.txt` 为准。

## `.zlo` 对象与 `obrld`

`-c` 只编译、不写最终映像。以下旧 `ZLO1`/`ZLA1` 对象模型示例需要显式 `--legacy`（默认已是 ZBIN kind=4 对象/kind=5 归档，见下文「ZCP3/ZBIN 目标」）：

```bash
obrc --legacy -c foo.obr -I 目录 -o foo.zlo
obrld --legacy a.zlo b.zlo -slot 2 -o kernel/start
obrar --legacy r lib.zla a.zlo b.zlo
obrld --legacy app.zla -pie -slot 0 -o bin/app
# 对象级链接（实验；对象必须由不带 -S 的 -c 生成）
obrld --legacy --object a.zlo b.zlo -pie -slot 0 -o app
```

- 对象魔数 `ZLO1`，格式版本和 ABI 版本独立记录；当前都是 `1`，build ID 是 `obrc-zlo-1`。
- 对象只存相对源路径、源文件哈希和头文件正文，不写宿主绝对路径、核心号、窗口起点或 `-slot`。
- section 至少包含 `CODE`、`DATA`、`BSS`、`RODATA`、`SYMBOLS`、`RELOCS`、`DEBUG`、`EXTRA`、`META`、`STRINGS`；数量和顺序不写死。
- 未定义符号、重复强符号、格式/ABI 不兼容都由 `obrld` 明确报错。`--dynamic` 允许全部未解析导入，`--dynamic-module 名字` 只允许指定模块。
- `obrld` 按输入顺序重建源文件和头文件，再走完整 `combine/check/generate`，因此逐文件对象链接的最终映像与旧全量编译逐字节一致；对象里的 `CODE`/`RELOCS` 在默认路径上只用于诊断，`--object` 才直接消费 `CODE`。
- `obrc -c -S`（`--source-object`）：只做 parse/sema，写“源 + 头 + 符号摘要”对象，**跳过代码生成**；专供 `obrld` 的源码级全量重建和构建缓存。`build-guest --incremental` 自动使用它；不带 `-S` 的 `-c` 仍是完整对象。
- `obrld --object`（实验）：直接消费 `.zlo` 的 `CODE`/`SYMBOLS`，按对象前缀重命名本地标签、把导入桩解析到导出或跨对象本地函数（含重载参数后缀）、按 `.zlo` 布局元信息自动分配常量区/static 区并重定位，合成入口前导；不再解析源码。要求对象由不带 `-S` 的 `-c` 生成，并与链接使用相同的 `-slot`/`-pie`/`-shared`/`-flat`。支持 `-debug`（合并对象调试段，二进制不变）、`--dynamic`/`--dynamic-module`（保留导入桩并写链接目录）、`.zla`、`-shared` 和析构清扫入口。默认 `obrld` 仍是源码级逐字节一致路径。
- `obrc -c` 可带 `-slot`/`-pie`/`-shared`/`-flat`，让对象 CODE 直接按最终布局生成；`-const-base`/`-static-base` 仍可手动指定常量/static 基址，但 `--object` 默认按对象元信息自动紧凑分配。
- `.zla` 是可选的 `ZLA1` 静态归档，成员就是完整 `.zlo`；`obrar t` 列成员，`obrld` 直接接受归档。
- 构建入口可选择启用链接结果缓存（`--link-cache`）：键包含对象内容哈希、链接 flags、目标**和 `obrld` 可执行文件哈希**；命中时校验产物哈希，损坏自动重编。`--clear-link-cache` 清空；显式 flag 默认关闭，`build-guest --incremental` 会自动启用。
- `-debug` 给对象写 `.zlo.debug`；`obrld -debug` 写最终 `.debug`。两者都不改变二进制字节。
- 客根构建默认走 modern 全量并行（`--jobs auto`，上限 16）；`--serial` 回退旧串行路径。

## 客根构建模式

在仓库根目录：

| 命令 | 用途 |
|---|---|
| `npm run guest` | 默认全量并行。每个目标一次 `obrc`，保留整单元内联/布局；本机冷构建实测约 79.4s（226 目标） |
| `npm run guest:serial` | 旧全量串行路径，用于对照/排障 |
| `npm run guest:verify` | 增量对象 + 链接缓存，最后额外用全量编译内核做逐字节校验 |

- `--incremental` 自动启用 `--link-cache`，对象用 `-S` 源对象（跳过代码生成）。本轮实测（`cache-dir` 为空起步、226 目标、jobs=16）：首次含 `--verify` `hits=0 misses=401 linkHits=0 ms=139904`；同缓存再跑含 `--verify` `hits=401 misses=0 linkHits=226 ms=58931`；仅增量链接 `hits=401 misses=0 linkHits=226 ms=10659`。`obrld` 按完整程序重建源码，最终映像与全量编译**逐字节一致**（`npm run guest:verify` 实测 kernel sha256 `54c9bc5305b7045c9704c910fa622f056d81927071071b9d9c17e349ac6c29d6`）。
- 对象/链接两级缓存都在内容寻址目录（默认 `.cache/obr`，已忽略），键包含编译器哈希、源/头内容、flags 和目标；链接命中还会校验产物哈希。
- `--verify` 只验内核：把当前 `kernel/start` 与一次全量编译的临时产物比 SHA-256，失配退出 1。它是门禁项，不进入默认构建。
- `--jobs auto` 的上限是 16：本机 24 逻辑核 `availableParallelism=24` 时 `resolveJobs("auto")=16`，显式 `--jobs 24/32` 仍接受；上限是调度折中不是宿主极限。本轮热链接缓存实测 jobs 1/4/8/16 为 6609/6400/6744/6561 ms（缓存命中阶段已近似常量），全量并行成本需按实测而非默认值估计。
- 只改内核时用 `node ZerOS-PRO/Hardware/Nas/Server/build-kernel.mjs`。默认是 ZBIN/ZCP3 全量内核构建（`--heap-bytes 33554432 --bit-address-memory`）；`--legacy` 走旧 `obrc -c -S` + `obrld -slot 2`/链接缓存路径（单源改动 `hits=23 misses=1` 约 **12.3s**，无改动链接缓存命中约 **0.1s**）。不碰 `/bin`、驱动、`/os`。

## 命令行参数

| 参数 | 含义 |
|---|---|
| `-o 程序` | 输出路径。旧链路以 `.zap` 结尾时二进制写到去掉后缀的路径，`-shared` 不以 `.zdll` 结尾时自动补后缀；默认 ZBIN 按 `-o` 原样写文件，不做后缀补全。 |
| `-I 目录` | 增加头文件搜索目录，可重复。查找顺序是输入文件目录、各 `-I` 目录、编译器旁的 `lib/`。 |
| `-version 1\|2` | 语言版本，缺省 `2`。必须不低于源文件里的 `#VERSION`；同一编译单元不能混用 1 和 2。 |
| `-slot 核心号` | 旧布局：栈、帧、静态区和堆加上 `核心号 × 268435456`。范围 `0–15`，缺省 `0`。默认 ZBIN 只把 `-slot 0..15` 当兼容占位，不应用槽位移；`-slot 16+` 拒绝。 |
| `-shared` | 编动态库，至少导出一个函数。旧链路还必须 `-slot 0`、不能有 `main`，后缀 `.zdll`；默认 ZBIN 写 kind=2 到 `-o` 原路径，不要求 `-slot 0`。 |
| `-pie` | 旧链路编可重定位可执行程序，必须 `-slot 0`，不能和 `-shared` 同时写；默认 ZBIN 接受为兼容占位，不改变映像字节。 |
| `-flat` | 旧链路任务窗口布局：栈、静态区、堆都在 512KiB 窗口内，由 `spawnFlat` 分配窗口；默认 ZBIN 接受为兼容占位，不改变映像字节。 |
| `-zap` | 旧链路在二进制旁再写 `.zap` 文本，供调试对照；默认 ZBIN 拒绝，用 `-debug` 写侧车。 |
| `-debug` | 在二进制旁再写 `.debug` 对照表/侧车（ZBIN 是 `obr-zbin-debug 1` JSON）；二进制与不加 `-debug` 时逐字节相同。 |
| `-c` | 只编译一个 `.obr` 成对象，不链接。默认 ZBIN 写 kind=4 对象，接受 `-slot`/`-pie`/`-flat` 兼容占位，拒绝 `-shared`、`-const-base`/`-static-base`、`-S`/`-zap`；旧链路写 `ZLO1`，可带 `-slot`/`-pie`/`-shared`/`-flat`/`-const-base`/`-static-base`，拒绝 `-zap`。 |
| `-S` / `--source-object` | 只和 `--legacy -c` 一起用：写“源 + 头 + 符号摘要”对象，跳过代码生成；供 `obrld` 源码级重建和构建缓存。默认 ZBIN 拒绝。 |
| `-public-header 名字` | 分离编译时额外声明哪些头文件里的函数可由本对象导出；可重复。 |
| `-zbin` / `-zcp3` | 显式选择 ZCP3/ZBIN 后端（当前默认）：64 寄存器、16 B 指令、字节指针，写 ZBIN 可执行（`-c` 写 kind=4 对象，`-shared` 写 kind=2；`-pie`/`-flat`/非零 `-slot 0..15` 作为构建命令兼容选项接受（统一使用装载期重定位 ZCP3 布局，不应用旧核心槽/任务窗口地址偏移；越界 `-slot 16+` 仍拒绝）；`-driver`/`--driver` 写 ZBIN kind=3 驱动映像（不能与 `-c`/`-shared` 同用；`obrld -zbin -driver` 链对象/归档为 kind=3；该产物当前仅作编译/打包/缓存校验，产品默认 `build-guest` 仍以 `--legacy` 生成可运行 ZPB1 `.zo` 驱动，ZBIN 客运行时为字节地址/96 B ZKABI2 信封且未映射旧位地址 home 窗或桥接旧服务 57/170/171，`--bit-address-memory` 也不改变这一点））；`--guest-panic`/`-guest-panic` 选择 fd2+exit255 的 svc 信封 panic 通道；`-no-block-lower` 关闭安全块降级。 |
| `--zcp3-opt` / `--no-zcp3-opt` | 仅 ZCP3/ZBIN：默认开启可达性函数剪枝与局部指令优化（`-zcp3-opt` 显式开启；`--no-zcp3-opt`/`-no-zcp3-opt`/`--no-opt`/`-no-opt` 关闭，用于 A/B 对拍与排障）；与 `--legacy` 互斥。详见 [docs/Zcp3Optimization.md](docs/Zcp3Optimization.md)。 |
| `-legacy` / `--legacy` | 切回旧 ZPB1/ZNB1/ZLO1/ZLA1 后端及其 `-slot`/`-pie`/`-flat`/`-S`/`-zap` 布局选项；不能与 `-zbin` 同用。 |
| `-module-name 名字`、`-module-version 版本`、`-module-abi N` | 仅 `-shared` 元数据侧车使用：`-module-name` 缺省取输出文件名（去扩展名、非法字符换 `_`），`-module-version` 写成 `MAJOR.MINOR.PATCH`（缺省 0.0.0），`-module-abi` 范围 0..1（缺省 1）。输出库旁写 `<库>.obrmeta`（`obr-module-meta 1`）。 |
| `--heap-bytes N` | 仅 ZBIN/ZCP3：DATA 零填堆大小，4096 倍数，范围 1048576..536870912，缺省 1048576。系统内核构建使用 33554432。 |
| `--bit-address-memory` | 仅 ZBIN/ZCP3：按机器位地址内存语义编译（`memory::moveBytes` 字节地址折算位地址，`memory::span`/`scan`/`spread` 助手使用 8 位/元素步长）；系统内核构建使用。 |
| `-h` / `--help` | 打印用法并退出 `0`。 |

`-flat` 的实际组合：

```text
-pie -slot 0 -flat       .zo 驱动（任务窗口里的可重定位程序）
-shared -flat -slot 0    flat .zdll 库
```

`-flat` 使用任务窗口布局时 `-slot` 被忽略，写 `-slot 0` 只是保持命令行统一。退出码：`0` 成功，`1` 编译/参数错误，`2` 缺少输入或 `-o`。

`examples/` 里以 `bad-` 开头的源文件应当在编译期被拒绝。运行时才失败的例子不用这个前缀。`ui-meter-runtime.obr` 能通过编译；`meter` 的最大值小于 1 时在运行时失败。

旧链路（`--legacy`）下，宿主编译器把语言版本 1 或 2 的 `.obr` 编成程序（默认 ZCP3/ZBIN 见下文「ZCP3/ZBIN 目标」）。`-version` 缺省是 2。旧链路默认只写无扩展名二进制，CPU 直接解码。能整段编成已登记的原生指令、又不是 `-pie` 或 `-shared`、也没有导入和重定位时，这份二进制是原生指令映像，魔数 `5A 4E 42 31`。文本寄存器 `r0` 至 `r7` 编成 `rax`、`rdi`、`rsi`、`rdx`、`rcx`、`r8`、`r9`、`r10`。返回值在 `rax`。前六个整数参数依次在 `rdi`、`rsi`、`rdx`、`rcx`、`r8`、`r9`，第 7 个起在软件栈。`rbx`、`rbp`、`r12` 至 `r15` 不分配。`call` 时 `rsp` 按 16 个八位组对齐，没有红色区。`*(long*)(基址 + 变址 * 步长)` 在步长是 8、16、32 或 64 位时收成一条带比例的访存；基址仍是位地址，低 3 位不是 0 时停机。其余仍是原来的程序映像，魔数 `5A 50 42 31`。原来的映像和版本 3 不收带比例的访存，编译器改用普通 `ldi`/`sti`，不因此中止编译。`-zap` 才在旁边写 `.zap`，内容是同一段程序的文本，用来对照调试。`-o` 以 `.zap` 结尾时，二进制写在去掉这个后缀的路径上。写入前会展开标号和 `call`。沙盒仍只接受 ZAP 文本。阶段分开：

| 文件 | 职责 |
|------|------|
| `token/Token.hpp` | 词法记号 |
| `Lexer.cpp` | 词法，含注释、`#VERSION`、`#LINK` 和 `#DYN` |
| `Parser.cpp` | 语法 |
| `type/` | 类型提升、加宽、标号名 |
| `Sema.cpp` | 作用域和语句检查 |
| `intrinsic/Intrinsic.cpp` | 一次调用对应一条已有 ZAP 的指令表，以及仍由编译器展开的库函数 |
| `codegen/Math.cpp` | 把仍是内建库的调用在调用处贴上 |
| `codegen/Layout.hpp` | 栈、帧、静态区和堆的位地址 |
| `codegen/Emit.cpp` | 印出一行，并记住帧基址还在不在 `r4` |
| `codegen/Fold.cpp` | 常量指针收成绝对地址 |
| `codegen/Inline.cpp` | 只调用一次的函数在那一处展开；多次调用只在副本总量更小才展开，否则留一份带标签的函数体 |
| `codegen/Lower{Util,Dtor,Fail,Flow,Struct,Span,String,Call,Expr,Stmt}.cpp` | 表达式和语句落到寄存器（按任务域拆分；Span=`span[T]` 切片降级；Flow=defer/assert/panic） |
| `codegen/Runtime.cpp` | 字符串复制和拼接 |
| `codegen/Collect.cpp` | 数组、列表、集合和映射的堆运行时 |
| `codegen/Generate.cpp` | 程序入口和 `main` |
| `image/Write.cpp` | 能编成原生指令时写原生映像，否则把展开后的 ZAP 写成原来的二进制。`-debug` 时在旁边再写 `.debug`，不改这串字节 |
| `image/Native.cpp` | 写出已登记的原生整数编码和 `0F 3F` 样例，并在启动时核对样例字节 |
| `image/NativeImage.cpp` | 把展开后的行编成原生指令。有一行编不了就整份退回原来的二进制 |
| `src/zcp3/` | ZCP3/ZBIN 后端（当前默认；`-zbin`/`-zcp3` 为兼容别名）垂直切片：`Zcp3Generator.hpp` + `Zcp3{Util,Expr,Stmt,Lang,Block,Transcode,Platform,Optimizer,Backend,Cli}.cpp`、`lib/obr.zcp3.mr` 低层声明，以及侧车解析/写出桥 |
| `obrc.cpp` | 读文件并调度编译流水线。默认走 ZCP3/ZBIN；旧链路（`--legacy`）默认只写无扩展名二进制，`-zap` 才写旁边的文本，`-debug` 写对照表，`-shared` 编动态库，`-pie` 编可重定位程序 |

## 这一版接受

数值复合赋值 `+=`、`-=`、`*=`、`/=`、`%=` 对字段、数组和列表元素以及解引用都执行读、运算、写回。左侧对象和下标只求值一次，在右侧求值前读取旧值。列表在右侧扩容后按原对象和下标重新定位，紧密布局字段按实际位宽写回。`map` 下标仍只支持 `=`；ZCP3 的 `span` 下标支持复合赋值/`++`/`--`（legacy 的 `span` 下标复合赋值仍拒绝）。回归见 `examples/compound-field.obr`、`examples/compound-location.obr` 和 `Toolchain/Build/CheckCompound.mjs`。

数值 `++` / `--` 可用于局部变量（含 `ref` 形参）、普通/嵌套结构体字段、类字段、packed 结构体与 union 的数值成员、array/list/span 下标和 `*指针`。prefix 返回写回后的新值，postfix 返回旧值；base 和 index 各求值一次，list 在 base/index 都完成后定位元素，因此 index 内 `push` 扩容不会留下失效地址。普通结构体/类字段和 array/list 槽保持 64 位访问，packed/union/span/指针按目标值宽读写，volatile 解引用在 legacy 走 `vld` / `vst`。`map` 下标、枚举、非数值、非左值、const、span 的 `.data` / `.count` 和 `out` 形参仍拒绝；这不扩展一般复合赋值。双后端执行及负例见 `Compiler/ObrCompiler/tests/update-lvalue.obr` 和 `Toolchain/update-lvalue.test.mjs`。

`string + char`、`char + string`、`char + char` 都先把字符装成单标量串，再按原顺序拼接。装箱期间另一侧保存在当前帧里。U+0000 也计一个标量。回归见 `examples/string-char-concat.obr` 和 `Toolchain/Build/CheckConcat.mjs`。

`obrc -slot N` 把栈、帧、静态区和堆加上 `N × 268435456`。`N` 是 `0` 至 `15`。不写或写 `0` 时仍是核心 0 的地址。数据地址由显式地址标记和绝对 `load`/`store` 指令跟踪，普通立即数不再按 `1048576` 等数值区间猜测。以上是旧链路布局；默认 ZBIN 只接受 `-slot 0..15` 兼容占位，不应用槽位移（`-slot 16+` 拒绝）。

`#DYN` 写在文件开头，不带参数。这个文件 `import` 的头文件里，没有函数体、也不是指令的声明变成导入：调用先跳到 `halt`，等 `attach` 改到库里符号相同的导出。符号把函数名里的 `::` 写成 `_`。导入项依次是符号名、模块名和指令编号。模块名就是 `import` 的名字。操作系统在进入 `main` 之前把每个模块装成 `/lib/模块名.zdll`，同一个模块只装一次。旧链路下 `obrc -shared` 编动态库必须 `-slot 0`，不能有 `main`，至少导出一个函数，二进制后缀是 `.zdll`；`-o` 不以 `.zdll` 结尾时，在去掉 `.zap` 之后的路径后面补上。默认 ZBIN 后端不自动补后缀，按 `-o` 原路径写 kind=2（`-slot 0` 等旧布局限制不生效）。数据地址由生成器的显式 `place.addr` 标记及 `load`/`store` 的地址语义记成数据重定位，装入时会加上目标核心的窗口位移；普通整数立即数（包括不小于 `1048576` 的完整 64 位常量）不参与重定位，也不受折叠阈值限制。旧链路下 `obrc -pie` 编可重定位的可执行程序，也必须 `-slot 0`，不能和 `-shared` 一起写（默认 ZBIN 接受 `-pie` 兼容占位，不改变映像字节）。它只记数据重定位，装入时按目标核心加上窗口位移。没有导出、导入，也没有 `-pie` 的程序仍是版本 1。动态库、带导入的程序和 `-pie` 的程序是版本 3：文件头 16 个八位组，第 12 个起是指令区字节数，链接目录紧跟这些指令。版本 2 没有这个长度，目录仍在逐条指令之后。

`obrc -version` 缺省是 `2`，也是当前最高语言版本。源文件没写 `#VERSION` 时按这次的 `-version` 编译。写出的 `#VERSION` 必须小于或等于 `-version`；`-version 2` 仍能单独编译 `#VERSION 1`。`#VERSION 2` 启用对象头、`interface`、`implements`、函数指针 `fn(...)` 和闭包类型 `closure(...)`（闭包只在 ZCP3/ZBIN 后端）。版本 2 的类在偏移 0 放 64 位对象头（class ID），字段从 64 位开始；版本 1 的类布局不变。同一个编译单元不能混用 1 和 2。接口声明写成 `interface 名字 { deRfun 方法(参数): 返回; ... }`，类写成 `class 名字 : 基类 implements 接口1, 接口2 { ... }`；类必须实现全部接口方法。接口变量是 64 位引用，通过对象头 class ID 查 itable 并间接 call；原生映像用 `itable.call`，链接程序和 `-pie` 回退仍用 class ID 比较链。

### ABI 版本记录

- 语言/对象 ABI 1：类字段从偏移 0 开始，没有对象头；单继承按基类字段在前排列。
- 语言/对象 ABI 2：类对象在偏移 0 放 64 位 class ID，字段从 +64 开始；接口和 `implements` 必须使用 ABI 2。
- class ID 用来查接口方法表；原生映像用 `itable.call` 间接调用，链接/PIE 回退比较链。
- 同一个编译单元禁止混用 ABI 1 和 ABI 2；旧二进制继续按 ABI 1 运行，重编到 ABI 2 时字段偏移整体后移 64 位，不能把两边的原始对象内存直接互换。
- `#VERSION` 只控制本次编译单元；没有单独的语言版本、二进制版本、ABI 版本字段时，以这份记录为准。

`deRfun`、`import`、`.mr` 函数头、`namespace` 与 `::`、`using`（含 `using Alias = Type;` 类型别名）、多个 `.obr` 一次链接。`.obr` 与 `.mr` 顶层都可声明/重复打开 `namespace`，`using`/`using namespace` 做文件/namespace 作用域的静态名称解析（细则见「namespace / using（前端名称解析）」）。某个 `.obr` 写了 `import` 时，和已导入头文件签名相同的 `deRfun` 是该声明的实现；对不上头文件的函数仍属于本文件。没有 `import` 的文件仍可单独编译，函数只在该文件内可见。`.mr` 里还可以写 `struct`（可带 `@Packed`）、`union`、`enum` 和 `const`，导入后与源文件里的类型/常量放在一起，名字不能重复。头文件常量先于源文件常量求值（头文件常量引用另一个模块尚未求值的头文件常量时按需先折，见下文「跨模块常量求值」），所以源文件常量可以引用头文件常量；头文件常量不能引用源文件常量。M-J 起 `.mr` 可以 `import` 其它头（声明按传递闭包复用，依赖头的常量先求值），顶层可以写 `public` / `private`（缺省 public）。完整编译读取头文件旁边的只读 `.manifest`：`impl` 列出的 `.obr` 并进同一次链接；`zdll` 至多一行相对路径，检查通过后留在这次编译里，标准输出一行 `zdll 模块名 相对路径` 可以读回；`version`/`abi`/`depends`/`requires` 记录本地版本与 ABI 约束并参与确定性解析，多个 `-I` 候选按最高满足约束版本选择；`import 模块 @ "约束";` 是版本化导入入口。仍然不打开、不要求存在、不链进。`-c` 通常不读清单，只有带约束或多候选需要版本选择时读取。细则在「只读清单」。

不递归、不含 `__zap__` 的函数，只被调用一次时在那一处展开，不另输出函数体。没有循环、没有 `goto` 和标号、没有 `static` 的函数，多次调用时比较展开副本的总量和「一份函数体 + 各处 `call`」：副本更小才在每一处展开，否则只留一份带标签的函数体。不再使用「调用不超过 96 处、展开后不超过 8 条语句」。更长、带循环，或展开会让映像变大的，只输出一份，调用处用 `call`。`main`、`export` 和被取地址的函数始终输出。最终映像不写从 `main`、导出符号和被取地址的函数到不了的函数；分发、函数指针和接口/覆盖表的目标仍保留。`obrc -c` 不按整程序可达性删对象里的函数。

`byte` / `short` / `int` / `long` / `ushort` / `uint` / `ulong`（`usize` 等价 `ulong`、`isize` 等价 `long`）/ `float` / `double` / `boolean` / `char` / `string` / `void`、任意层 `类型*` / `类型**` / `类型***` 多级指针（含只读 `const T*`、`const T**`、`const volatile T*` 等，见「多级指针（T** / T***）」）、`fn(参数): 返回` 函数指针（可失败形 `@Fails fn(...)`，见「函数指针 fn(...)」）、`@Packed struct` 与 `union 名字 { 成员; }`、`array[元素]` / `list[元素]` / `set[元素]` / `map[键, 值]`、`&` 取变量地址（`&函数名` 取函数地址）、`*` 读写真值、`(long*)4096` 以及 `(结构体*)地址`、`(枚举*)地址` 这种把整数当成位地址的转换（来源必须是整数），`(类名*)引用` 这种类引用强转（来源必须是类引用：派生→基类免检，基类→派生按对象头 class ID 运行时检查，检查失败停机且 `rax` 是 -1，无关两类拒绝，版本 1 的类没有对象头不能做，`null` 通过；声明里的 `类名*` 仍拒绝）、`(int)` / `(long)` / `(short)` / `(byte)` / `(ushort)` / `(uint)` / `(ulong)` / `(usize)` / `(isize)` / `(float)` / `(double)` / `(char)` / `(boolean)` 标量显式转换、`(枚举名)表达式` 显式转成该枚举、`if` / `else`、`while`、`switch` / `case` / `default` / `fallthrough`、`break` / `continue`、`goto 标号` 与单独成句的 `标号:`（同一函数内，可向前或向后跳）、`defer 表达式;`、`assert 表达式 [, "消息"];`、`panic("消息");`（见「defer / assert / panic」）、`?:`、赋值和复合赋值（`long` 赋给 `int` 或 `short`、`int` 赋给 `short` 时按目标位宽截断；`byte` 不与别的数值混用）、`++` / `--`、算术、关系（两侧同一有符号整数类型、都是 `char`，或两侧都是无符号整数；有符号与无符号拒绝）、相等（无符号之间可不同宽度）、位运算、移位、`**`、逻辑短路、字符串拼接、字符串按标量内容相等、`length(字符串)` 与 `length(集合)`、`字符串[下标]`（一个码点，结果是 `char`；`length` 计标量，堆上从 +64 位起每 32 位一个小端标量，源文件按 UTF-8 解开）、`字符串.sub(起始, 个数)`（新字符串，个数为 0 是空串对象；越界和下标同一条路：版本 2 接住时失败值 code 1，没接住停机且 `rax` 为 -1，版本 1 停机；用已有的 `move` 一次搬走）、数组、列表和映射的下标（`m[k]` 和 `get` 一样，`m[k] = v` 和 `put` 一样；集合没有下标）、`static` 变量、`const` 标量常量、`var[类型]`、超过 6 个的参数（从第 7 个起放在栈上）、浮点 `%`（`fmod`）、递归、`0x` 整数字面量（无后缀按值落 `int` / `long` / `ulong`，`L` 为 `long`，`U` 为 `uint`，`UL` / `LU` / `ULL` 为 `ulong`；细则见「无符号整数族」）。

`const 类型 名字 = 初值;` 当前支持 `byte`、`short`、`int`、`long`、`ushort`、`uint`、`ulong`、`float`、`double`、`boolean`、`char`、`string`、结构体和类。初值可为字面量、枚举、已定义常量、一元 `+` / `-` / `~` / `!`、二元算术/比较/逻辑/位运算/移位、三元表达式和标量显式转换；常量在 Sema 阶段替换，不分配运行时槽，不能取地址或赋值。整数常量按声明类型检查范围，溢出报错；需要截断时写显式转换。文件级常量在当前编译单元内可见，`.mr` 常量随 `import` 进入编译单元。`const string` 只接受字符串字面量或已定义字符串常量；内容进入单元级只读字符串表，启动时写到堆起点前，并把堆指针移到表后。`const 结构体` / `const 类` 使用聚合字面量 `Pair { a = 1, b = 2 }` / `Point { x = 1, y = 2 }`，字段名必须齐全且类型一致；常量结构体的字段可写常量表达式（标量、字符串、枚举、`null` 等），但暂不支持嵌套结构体字段；`@Packed` 结构体和 union 不能使用常量聚合字面量；类引用字段可指向 `null` 或兼容的 `const` 类常量（类对象可嵌套引用）。类常量静态分配对象，按类布局写字段，`#VERSION 2` 类会写对象头 class ID，可用于接口派发；聚合字面量不调用构造函数。动态库暂不支持 `const string`、`const 结构体` 和 `const 类`。常量字符串可以用 `+` 拼接字符串字面量、已定义字符串常量和 `char`。

### 跨模块常量求值

跨模块头文件常量求值已修复：Sema 先登记全部常量的名称、模块归属、私有性和是否来自头文件，再按声明顺序求值；求值头文件常量时遇到另一个模块尚未求值的头文件常量，会在完成访问检查后按需递归求值（支持任意层 `import`、`obr::` 限定名、循环引用检测——互指报「常量循环引用」，并保存/恢复当前模块与头文件上下文）。只有头文件常量引用另一个模块的头文件常量会触发按需先折；同一模块内后向引用、源文件常量之间的后向引用、头文件引用源文件常量和私有常量访问仍按原规则拒绝（分别报「常量只能使用字面量、枚举或已定义常量」和「访问私有常量」）。`obr.fs.binary` 的 `const long MaxBytes = obr::stream::MaxBytes;` 已可独立编译，回归见 `Toolchain/library-const-eval.test.mjs`（覆盖嵌套跨模块头、公开库头、同模块前向、头引用源、私有常量和循环引用；默认 ZBIN 与 `--legacy` 共用同一 Sema 逻辑）。

标量显式转换按目标位宽截断：`int` 保留低 32 位并按有符号解释，`short` 保留低 16 位，`byte` 保留低 8 位，`ushort` / `uint` / `ulong` 分别保留低 16 / 32 / 64 位并按无符号解释（有符号与无符号互转保留同一低位位型，例如 `(uint)-1L == 4294967295U`），`char` 保留低 21 位并拒绝超出 `U+10FFFF` 的值，`boolean` 按非零为真。浮点转整数向零截断，NaN、Inf 或超出 64 位范围运行时停机；无符号整数转 `float`/`double` 按无符号值零扩展，`ulong` 最高位为 1 时 legacy 用高位拆分转换保证数值正确。当前后端把 `float` 和 `double` 都存成二进制 64，两者之间的显式转换不改变位型。

`sizeof(T)`、`offsetof(T, 字段名)`、`alignof(T)` 是编译期内建调用，不新增关键字、不新增 CPU 指令：解析期特判（类型实参复用 `parseType()`，`offsetof` 第二参是字段名标识符），Sema 期折成 `long` 的 `LitInt`，普通表达式与常量上下文（`const` 初值、`case` 标签、枚举值、聚合字面量）同一结果，零运行时。单位是位（bit），与 `field.offset`、`home + 128` 这类手算布局同一尺。三个名字保留（同 `__dtor_` 先例）：用户函数、常量同名在 Sema 拒绝；参数是类型不是表达式，普通调用形态本就无法解析，不做可遮蔽设计。语义：sizeof = 存储跨度（槽粒度）——标量/指针/引用 64 位一槽，struct = 字段数×64，class =（对象头 + 字段数）×64（`new` 的分配跨度；`#VERSION 2` 含 1 字对象头、`#VERSION 1` 无头），字符串/集合是引用宽 64，`sizeof(void)` 等非法形态拒绝；offsetof = 字段位偏移（class 含对象头，仅直接字段名）；alignof = 八位组区自然宽度——byte 8/short 16/int 32/char 32/boolean 8/ushort 16/uint 32/long/float/double/ulong/指针/引用 64，struct/class = 各字段最大值。sizeof 是槽跨度（`byte` 的 sizeof=64），alignof 是值自然宽度（`byte` 的 alignof=8），两把尺分别对应槽密度与八位组区。折叠管道：布局（`layoutStructs`/`layoutClasses`）先算，文件级 `const` 折叠挪到布局之后（布局不读常量，无循环依赖；常量引用常量仍按声明序，头文件常量先于源文件常量），枚举值折值再排在常量之前（含跨枚举 DFS）；泛型模板内 `sizeof(T)` / `sizeof(T*)` / `sizeof(T**)` 经单态化文本替换通道（`typeArgsText`）随实例化替成实参形态（保留指针层数；任何层指针宽 64 位），实例化后按实例布局求值。

`array`、`list`、`set`、`map` 不是关键字。`new array[long](长度)` 在堆上分配，长度是负数时运行时停机。`new list[string]()`、`new set[long]()`、`new map[string, long]()` 不要参数。它们都是一个 64 位引用，可以作参数、返回值和字段，`==` 比的是引用，`null` 可以赋给它们。结构体元素按值存取（装箱副本）；集合的键不能是结构体（`set[Pair]`、`map[Pair, ...]` 编译失败），集合后面再写 `*` 会拒绝。列表用 `push` / `pop`，集合用 `has` / `add` / `remove`，映射用 `has` / `put` / `get` / `remove`。已有的键再 `add` 不变，`put` 只换值。没有这个键时 `get` 停机，`remove` 则什么都不做。映射还可以写 `m[k]` 和 `m[k] = v`，分别和 `get`、`put` 一样：读出当前值，没有这个键就停机（版本 2 是失败值 code 3，未接住时终止且 `rax` 是 -3）；写入时已有的键换值，个数不增加，没有的键就放进去。集合没有下标，写出来编译失败。正例是 `examples/map-index.obr`（写入、读回、覆盖已有键）和 `examples/map-index-miss.obr`（缺键停机）；`examples/bad-set-index.obr` 仍然编译失败。没有垃圾回收。两侧都是 `string` 时，`==` 和 `!=` 按 Unicode 标量内容比较：同一引用相等，两份空字符串相等，标量不同为假。未写初值的 `string` 和赋成 `undefined` 的 `string` 是空引用 0；空引用与空引用相等，空引用与任何字符串对象不相等，包括 `""`。`null` 字面量不能赋给 `string`，也不能和 `string` 比较。类引用、接口引用、函数指针、整数、枚举和集合的 `==` 不变。比较用已有指令，同一引用先走引用相等，其余整段标量一次比完。

`span[T]` 是两字切片值类型（元素位地址 + 元素个数），零分配、无对象头、不进任务结构（M-B）。类型表示走集合同一形状的五元组：`TypeKind::Span` + `typeName` = 元素描述（`span[byte]` → typeName `byte`），泛型替换（`span[T]` → 实例化）走 `substText` 同一文本通道。解析：`parseType` 的 `span[` 分支（`ParserType.cpp`，与单元素集合同形）+ `parsePrimary` 的构造特判（`span[T](地址, 个数)` 收成 Call 负标记 -10；只认裸「span[」形态，`obr::ui::span`/`obr::text::span` 等调用不受牵连，`looksLikeDecl`/`scanTypeAt` 消歧同集合先例）。语义：元素步长 = M-A 的 `alignof`（值宽度：byte 8/short 16/int·char 32/long·float·double·指针 64 位），元素按八位组密度用 `ldi/sti.octet/16/32/64/f64` 存取（`byte` 读出 `and 255` 压回 0..255，与 `obr::oct` 同口径）；`s.sub(起, 个数)` 收成 -11；`.data`/`.count` 读两字（只读）；下标/子切片越界造 Plan 2 失败值（code 1 = 下标越界，与容器同一失败面）进 `emitFailCheck` 归宿链（try → @Fails → 未接住终止 `rax = -code`），不 halt、不另设停机。值语义完全复用结构体通道：传参展平两字、返回走 `retSlot` 隐藏目的槽（`Function.retSlot`，与结构体返回同一机制）、赋值/初值两字拷贝（`emitStructValueTo` 直写目的块），`sizeof(span[T])` = 128。降级集中在 `codegen/LowerSpan.cpp`（构造/子切片直写、下标元素地址带越界检查、元素读写）。槽密度区不用 span：array/list/set/map 元素槽是一字（含装箱引用），数组、列表和映射用下标，集合没有下标，集合元素/类字段不收 span；legacy 后端接口方法不按值收 span（同结构体）；ZCP3 接口方法支持按值收/返回 span，`Iterable.next()` 也可返回 span 供 `for-in` 按值遍历。`out`/`ref` 形参收 span 走一个地址字（见下节，M-C 已启用）。span 保留给切片类型（类/结构体/枚举/接口同名拒绝，函数名不受限）。

ZCP3 还能把局部 `span[byte]`（含 `.data + 常量偏移`）上的规范 `while` 循环降级为 `repeat`、同向复制 `move`、前缀比较 `span`、首次查找 `locate`、字节比较 `compare`、字节统计 `scan`。循环入口快照相关 `.data/.count`；起始下标非负、空循环、块长上限、各 span 剩余容量、MMIO/当前帧及操作数槽重叠都有运行时守卫，任一失败就跳回完整原标量循环，保留逐字节部分输出与原有错误语义。动态复制只在目标不高于源或范围不重叠时走块指令，错误方向重叠回退；volatile 不降级。裸地址、其他元素类型及 vector/transcode/spread 不在这次扩展内。

**迁移余量（M-B 库侧收口后待办）**：`Compiler/ObrCompiler/lib/` 已完成 `obr.sys.oct` 的 `copy/get/put/eq` span 形态（copy/eq 旧签名转调新实现、逐字节一致；get/put 单地址形态保留原实现，其 span 形态标 `@Fails`）、`memory::copy/fill/eq` 包装层 span 形态（声明面随 `obr.sys.oct.mr` 发布——`memory.mr` 本体在 `ZerOS-PRO/Hardware/Memory`，是纯指令声明头，声明面并入它属 ZerOS-PRO 侧余量）、`obr.sys.nas` 的 `read/write` span 形态与 `listAt` raw span 分页（旧目录窗和 `readdirCached/readdirAt` 已删除，目录统一走 ZNP2 list64 的 64 位 snapshot/cursor）。按清表六批，Resource 侧第 1 批（83 文件 487 处 `copySpan`）与第 5-6 批（设备环/字体标量区、内核 vfs `bytes(home)` 搬运）本轮未动，属并行任务持锁面；`obr.sys.os` 的 `bound/mmap/munmap/install/admit/attach` (address,length) span 形态需新名（指令名不能同名重载），随 Resource/内核批一起评估。

### 指针算术/下标与显式堆（方向 1/2 MVP）

- 指针算术与指针下标只在默认 ZCP3/ZBIN 后端支持；`--legacy` 在 Sema 阶段带 `文件:行:` 明确拒绝，不按位地址静默计算。普通 `T*`（点类型为标量 byte/short/int/long/ushort/uint/ulong/float/double/char/boolean、指针、结构体、`@Packed struct`、union，枚举取其底层宽度）支持 `p + n`、`n + p`、`p - n`（n 为整数或 char；拒绝浮点/指针），同点类型 `p - q` 返回 `long` 元素差；`p[i]` 读写并可按既有指针左值规则用于赋值、复合赋值、`++`/`--`、`out`/`ref` 实参。`p += n`、`p -= n`、`++p`、`--p` 同样支持；`volatile T*`/`volatile T**` 保留 volatile 层，`const T*`/`const T**` 保留只读层（算术结果仍只读，写解引用仍拒绝，见「只读指针（const T*）」与「多级指针（T** / T***）」）；无符号元素类型的步长同样取自然值宽：ushort 2、uint 4、ulong 8。类/接口引用、string/集合、函数指针不做指针算术并明确拒绝。多级指针（`T**`/`T***` 等）外层按元素 `T*`/`T**` 指针槽步长 8 字节移动/下标：`pp + n`、`pp[i]`（返回 `T*` 左值）、`pp[i][j]` 继续解引用，同点类型 `pp - qq` 返回元素差；`++`/`--`/`+=`/`-=` 同样按外层步长 8 移动；`--legacy` 对多级指针算术/下标与一层一样带定位诊断拒绝。步长按 ZCP3 字节地址的真实布局：byte/boolean 1、short 2、int/char 4、long/float/double/指针 8、普通结构体 `words×8`、`@Packed` 结构体 `bits/8`、union `bits/8`。原始指针算术不做隐藏边界检查（安全切片仍用 `span[T]`）；空指针/越界解引用与既有 `*p` 同一停机/失败口径，不另造失败对象。回归见 `Toolchain/obr-pointer-memory.test.mjs`、`Toolchain/obr-multilevel-pointer.test.mjs` 与 `Toolchain/obr-backend-matrix.test.mjs` 的 `pointer_arithmetic_subscript` / `multilevel_pointer_arithmetic` 行。
- 显式堆沿 `memory::*` 声明体系，`ZerOS-PRO/Hardware/Memory/memory.mr` 声明 `memory::alloc(long bytes): byte*` 与 `memory::free(byte* block): long`（仅 ZCP3/ZBIN 可执行/驱动；默认 ZBIN `-pie` 是兼容可执行布局也支持；legacy 与 `-shared` 在 Sema 拒绝，`-c` 对象随可执行/驱动链接兼容）。`alloc` 成功返回至少 16 字节对齐、清零的载荷；`bytes <= 0`、对齐上取整超限或 DATA 堆耗尽返回 `null`（不 halt、不损坏堆）。`free(null)` 是无害空操作，成功返回 0；未对齐/越界/内部指针/重复释放/非 alloc 指针/块头或块尾魔数或容量损坏返回 `-22`，不破坏堆。块布局为 32 B 块头（alloc/free 魔数、requested、capacity、空闲链 next）+ 载荷 + 16 B 块尾（魔数 + capacity 校验）；容量 16 字节向上取整，空闲块确定性 first-fit（LIFO 插入）复用，释放大块可按 48 B 额外开销加 16 B 最小载荷切分余块。显式堆块与编译器 bump 分配（内部 `__zcp3_alloc`，字符串/集合/闭包/fail 等自动对象）共用同一 DATA 堆高水位、互不踩踏；显式 `free` 只回收显式块，不回收任何自动分配对象（无 GC 边界不变），自动分配耗尽仍保持既有 halt `r0=-1`。所有 helper/数据符号都在映像内，对象/归档/链接兼容，现有 ABI 与跨映像指针规则不变；不要把它与 guest 任务窗口堆 `obr.mem.heap` 混用。回归见 `Toolchain/obr-pointer-memory.test.mjs` 与 `Toolchain/obr-backend-matrix.test.mjs` 的 `memory_alloc_free` 行。

### namespace / using（前端名称解析）

- 语法：`.obr` 与 `.mr` 顶层都可写 `namespace 名 { ... }`，支持嵌套与重复打开；块内允许现有顶层声明（函数，含泛型、`@Fails`、`async`、`closure`/lambda；`class`、`interface`、`struct`、`union`、`enum`、`const` 等，`.mr` 仍按既有规则只收函数头/struct/union/enum/const）。函数体/普通块/类/结构体等内部不能再写 `namespace`；`namespace` 前不能写 `public`/`private`；`import` 只允许文件顶层，不能写进 namespace 块。`using` 只能写在文件顶层或 namespace 块顶层（前不能写可见性或 `;`），两种写法：`using app::math::add;` 引入单个名字（函数重载集合、`class`/`interface`/`struct`/`union`/`enum` 类型、`const`、枚举值如 `using app::Color::Red;`）与 `using namespace app::math;` 引入目标命名空间的名字候选。同一位置还可写类型别名 `using Alias = Type;`（名字不能带命名空间限定，目标为目标类型或限定类型名；细则见「类型别名（using Alias = Type;）」）。`using` 是上下文保留关键字（`Lexer`/`Tok::Using`），不支持 `public using`、块内 `using`；泛型类型别名 `using A[T] = ...;` 明确拒绝（留作后续）。
- 查找顺序固定（不依赖文件/import/声明遍历顺序）：1 局部变量/参数/类型参数（类方法里的 `this` 字段仍按原规则优先）；2 当前及外层 namespace 的显式声明（内到外；文件根的本文件声明算显式）；3 本文件词法链上的单名 `using`（内层作用域优先）；4 本文件词法链上的 `using namespace` 候选（多个不同目标合并后按重载/歧义判定）；5 全局/导入声明（文件根的头文件声明）。类型位置（含集合/泛型/`new`/cast/`sizeof`/`offsetof`/`alignof`/枚举值）与表达式位置共用同一套解析；`using 名字;` 与 `using namespace` 只对所在文件的所在 namespace 作用域生效，不从 `.mr` 泄漏/重导出给导入方，也不改变被引入实体的全限定名/符号/mangle/ABI（仍按 `::`→`_`）。类型别名例外：`.mr` 里声明的 `using Alias = Type;` 随头文件对导入方可见（按全限定名或导入方自己的 `using` 使用），`.obr` 类型别名只在声明文件内可见、不跨源文件泄漏；别名在 `combine` 前由 `src/type/Alias.cpp::resolveTypeAliases` 展开为真实目标类型，不改变目标类型的 ABI/mangle/符号。
- 冲突与诊断：同文件同作用域用 `using` 把同一短名指向不同目标报 `using 冲突` 并列出全部候选；完全相同的 `using` 重复书写幂等。未知命名空间、目标不是命名空间、命名空间里没有该成员、引入类/接口成员、引入 private 声明（跨模块）都在 `using` 所在行报 `文件:行:`。同一优先级出现多个不同目标且无法唯一确定时报 `有歧义：候选 a::X、b::X`（类型、常量、调用、取函数地址），候选按全限定名排序；显式声明按上述优先级遮蔽 `using namespace` 候选。`.mr` 声明按头文件作用域规范化类型后与 `.obr` namespace 实现做既有签名匹配；版本化 `import`、public/private、多条 `.obr`/对象/归档/共享库/驱动沿用既有规则。
- 后端：属于前端，默认 ZCP3/ZBIN 与 `--legacy` 一致支持；`closure`/lambda/绑定方法仍按既有只在 ZCP3/ZBIN 支持、legacy 明确拒绝。类型别名的冲突/成环/未知目标/泛型实参诊断同样在前端带 `文件:行:` 报出。回归见 `Toolchain/obr-namespace-using.test.mjs` 与 `Toolchain/obr-backend-matrix.test.mjs` 的 `namespace_using_lookup` 行。

### 无符号整数族（ushort / uint / ulong）

- 类型：新增 `ushort`（16 位）、`uint`（32 位）、`ulong`（64 位）三种无符号整数；`usize` 与 `ulong` 是同一个类型，`isize` 与 `long` 是同一个类型（同类型、同重载、同 mangle、同字面量口径，不另建独立类型；`sizeof(usize)=sizeof(ulong)`、`alignof(isize)=alignof(long)=64`）。不提供 `u8`/`u16`/`u32`/`u64` 等固定宽度别名。`byte` 仍是 8 位独立类型，保持不与其他数值隐式混用的隔离。
- 字面量：整数后缀大小写不敏感。`U` 是 `uint`（超出 32 位在词法阶段报 `line N: U 字面量超出 uint 范围`）；`L` 仍是有符号 `long`（超出 63 位正数报 `L 字面量超出 long 范围`）；`UL` / `LU` / `ULL` 是 `ulong`（完整 64 位范围，包括 `18446744073709551615UL`）。任何字面量超过 64 位无符号上限都在词法阶段报 `line N: 整数字面量超出 64 位范围`。无后缀整数字面量按值自动落类型：`<= 2147483647` 为 `int`，`<= 9223372036854775807` 为 `long`，更大的为 `ulong`；`0x` 十六进制同样规则。
- 上下文与混用：有符号和无符号整数禁止隐式混用（算术、位运算、关系/相等、移位、赋值/初值/实参/返回/字段/集合元素），错误信息为 `有符号和无符号整数不能隐式混用，要显式转换` 或目标赋值诊断，带 `文件:行:`。无符号之间只允许安全加宽 `ushort → uint → ulong`，二元算术取更宽的无符号类型；无符号窄化和有符号↔无符号改变都必须显式转换。无后缀整数字面量在无符号目标/运算中若值落在目标范围（含 `ushort s = 65535;`、`s + 1`、复合赋值右侧字面量）会按该无符号类型适配；带 `U`/`UL` 后缀的字面量类型固定，不能隐式收窄到更窄无符号类型。`byte` 的隔离规则不变。
- 运算：无符号算术、位运算、一元 `-`/`~` 按位宽回绕（`ushort`/`uint` 结果掩到低 16/32 位，`ulong` 64 位自然回绕）；比较、`/`、`%`、`>>`、`>>>` 按无符号语义；左移结果保持无符号类型并按宽度掩码；常量折叠与运行时一致。移位计数：`ushort`/`uint` 左值沿用 mod 32，`ulong`（含 `usize`）用 mod 64（常量折叠、ZCP3、legacy 一致）；有符号既有移位行为不变。除零/取余零在常量折叠报错，运行时按既有错误口径。无符号之间可比较（包括不同宽度无符号）；有符号与无符号关系运算拒绝。
- 显式转换、常量与枚举：`(ushort)` / `(uint)` / `(ulong)` / `(usize)` / `(isize)` 为标量显式转换，按目标位宽截断/零扩展，与有符号互转保留低位位型（`(uint)-1L == 4294967295U`、`(long)1UL == 1L`）；转 `float`/`double` 按无符号值解释。`const` 支持三种无符号类型，按目标范围检查（溢出报 `常量超出 ushort/uint/ulong 范围；需要截断请显式转换`）。枚举底层可写 `enum E : ushort / uint / ulong`（`usize` 等价 `ulong`），枚举值按底层范围检查；`int` 枚举仍拒绝直接写无符号字面量常量（`int 枚举不能写无符号常量`），`switch` 无符号选择子的 case 也做范围检查。
- 布局/容器/泛型：`sizeof` 仍按槽粒度 64 位；`alignof` 为 `ushort 16`、`uint 32`、`ulong/usize 64`；`@Packed` 结构体/union/`span[T]` 按自然值宽（2/4/8 字节）存取，`offsetof` 按位计；ZCP3 指针算术步长 `ushort* 2`、`uint* 4`、`ulong* 8`。数组/列表/集合/映射、`for-in`、`span`、泛型实例、接口、闭包（ZCP3）、`const` 聚合和 `sizeof`/`alignof`/`offsetof` 均支持无符号类型。
- 后端：默认 ZCP3/ZBIN 与 `--legacy` 都支持无符号整数的读写、加减乘、位运算、比较、16/32 位除/余、左移/16/32 位右移、容器/打包/span/接口/泛型。旧 ZAP 只有有符号比较/移位且 `udiv` 只接受 `< 2^63`，因此 `--legacy` 对 `ulong`/`usize` 的 `/`、`%`、`/=`、`%=` 以及 `>>`、`>>>` 在 Sema 阶段带 `文件:行:` 明确拒绝（`无符号 64 位除法/取余只在 ZCP3/ZBIN 后端支持（--legacy 不支持）` / `无符号 64 位右移只在 ZCP3/ZBIN 后端支持（--legacy 不支持）`），不静默按有符号算错；legacy 的 64 位无符号比较用符号位翻转（`xor 0x8000000000000000` 后按有符号比较），`ULong` 转 `float`/`double` 用高位拆分转换，数值正确。回归见 `Toolchain/obr-type-integers.test.mjs` 与 `Toolchain/obr-backend-matrix.test.mjs` 的 `unsigned_integers` / `ulong_high_division_shift` 行。

### 类型别名（using Alias = Type;）

- 语法：在 `.obr` 或 `.mr` 的文件顶层 / `namespace` 块顶层写 `using Alias = 类型;`（与其它 `using` 同一位置，前不能写可见性）；别名名字不能带命名空间限定，目标可以是内置类型、已有的 struct/union/enum/class/interface、集合/`span`/函数指针/`closure`、带 `const`/`volatile` 的指针、限定名类型或另一个类型别名；支持别名链（`using A = B; using B = C;`）。`using Alias = ...;` 可出现在 namespace 内，随后按该 namespace 的全限定名或 `using` 引入使用。
- 展开时机与可见性：Sema 的 `combine` 之前由 `src/type/Alias.cpp::resolveTypeAliases` 全局解析并展开为真实目标类型，别名本身不进入类型表/ABI/符号/mangle；`.mr` 中声明的别名随头文件对导入方可见（可用于导入方的变量、字段、函数签名、`new`、cast、泛型实参、`sizeof`/`alignof`/`offsetof`、`const` 聚合等），`.obr` 中声明的别名只在声明它的源文件内可见，不泄漏到同一链接的其它 `.obr`。头文件别名参与版本化 `import`/清单/对象/归档/链接，`.mr` 头用别名写的函数头与 `.obr` 实现用展开后的真实类型写的签名按规范化目标类型匹配；共享库导出边界同样按真实目标类型生成符号。
- 可用位置：局部变量/参数/返回值/字段/结构体成员、`array`/`list`/`set`/`map`/`span` 元素、`fn(...)`/`closure(...)` 签名、cast、`new`、`sizeof`/`alignof`/`offsetof`、`const` 聚合字面量、泛型实参和泛型基名（如 `using BoxGen = Box; BoxGen[uint]`）。别名可包装只读指针（`using Ptr = const long*;`）并继续沿用只读规则；别名也可直接指向多级指针（`using PP = long**; using TP = long***;`），在变量/参数/返回/字段/集合/泛型实参等位置展开。在已解析为指针的别名上再追加 `*`（旧写法 `using P = long*; using Q = P*;`）仍保留原有限制并报 `只接受一层指针`；需要多层请直接写 `using Q = long**;`。
- 诊断（均带 `文件:行:`）：成环报 `类型别名成环 A`；重复定义报 `类型别名重复定义 A`；与已有类型/命名空间/常量/函数同名分别报 `类型别名与已有类型/命名空间/常量/函数同名`；与 `using` 引入同名报 `类型别名 X 与 using 引入同名（using 冲突）`；目标未知、目标是命名空间、常量或函数报 `类型别名目标不是类型...`/`未知类型 ...`；别名用内置类型名或保留名（`span`/`fail`/`sizeof`/`offsetof`/`alignof`）报错；`using V = void;` 报 `类型别名不能指向 void`；`using Q = P*;`（P 已是指针）报 `只接受一层指针`；`using namespace A;` 的 A 是类型别名报 `using namespace 的目标不是命名空间...`；对别名再带泛型实参会报 `类型别名 ... 不能带泛型实参`。泛型类型别名 `using A[T] = ...;` 暂不支持，解析期明确报 `泛型类型别名暂不支持（后续）`。
- 后端：别名纯前端展开，默认 ZCP3/ZBIN 与 `--legacy` 一致支持；`closure` 等仍只在 ZCP3/ZBIN。回归见 `Toolchain/obr-type-alias-constptr.test.mjs` 与 `Toolchain/obr-backend-matrix.test.mjs` 的 `type_aliases` 行。

### 只读指针（const T*）

- 语法：类型位置支持 `const T*`（点类型只读）与 `const volatile T*`；`volatile const T*` 也接受并规范化为 `const volatile T*`（类型文本/重载/mangle 同一）。`const` 只能修饰指针类型（`const 只能修饰指针类型，要写 const T*`），`volatile` 仍只允许单字标量点类型（含 `ushort`/`uint`/`ulong`）。多级只读指针 `const T**`/`const T***` 按同一前缀写法自然扩展，const 作用于整条解引用链的最终点类型 `T`，分层规则见「多级指针（T** / T***）」。旧的文件级/局部 `const 类型 名字 = 初值;` 常量声明保持不变；局部声明开头的 `const T* p`/`const T** pp` 由前瞻与旧 const 声明消歧，`const long K = 6L;`、`const string S = ...;` 继续工作。
- 只读规则：只读指针的解引用结果不可写：`*cp = ...`、`*cp += ...`、`(*cp)++`/`--`、`cp[i] = ...`、`cp.field = ...`、结构体字段解引用继承只读、只读字段成员写入都报 `只读指针指向的值不能修改`；只读解引用也不能作 `out`/`ref` 实参（`只读指针指向的值不能作为 out/ref 实参`）。指针变量本身可重新赋值（`cp = ...` 允许）；`null`/未初始化零仍可赋值与比较。只读位沿指针算术/下标/`++`/`--`（ZCP3）结果保留，沿结构体字段/集合元素/泛型实参/函数返回值传递。多级 `const T**` 的中间指针槽 `*pp` 可写但类型是 `const T*`（不能写入 `int*` 等不兼容类型），`**pp`/终点的 `T` 只读不可写。
- 转换：`T* → const T*` 隐式允许（初值、赋值、返回、实参、字段、集合、泛型、函数指针/接口/闭包签名均可）；反向 `const T* → T*` 隐式拒绝并报 `只读指针不能隐式转成可写指针，要显式转换`；多层 `T** → const T**` 隐式拒绝并报 `可写多层指针不能隐式转成只读多层指针，要显式转换`（防 const 漏洞）；反向 `const T** → T**` 同样报只读指针错误。显式强转 `(T*)cp`/`(const T**)pp`/`(T**)cpp`（同点类型同层数）作为低层写出口允许，是逃逸只读约束的唯一通道。`volatile` 位仍按既有规则逐位匹配：`volatile T* → const volatile T*` 允许（只加 const），`volatile` 与普通指针之间隐式互转仍拒绝（`volatile 指针和普通指针不能隐式互转，要显式转换`），涉 volatile 的显式转换仍只在同点类型之间放行；`volatile T**` 按链式 volatile 处理（见多级指针节）。`const` 指针参与函数签名与重载区分（`f(long*)` 与 `f(const long*)`、`f(long**)` 与 `f(const long**)` 是不同重载）；接口实现的方法签名必须精确匹配 `const`，否则报未实现接口方法。
- 后端：解引用/字段/集合/泛型/接口/函数指针等只读类型检查属于前端，默认 ZCP3/ZBIN 与 `--legacy` 一致；`const T*`/`const T**` 的闭包签名与指针算术/下标/`++`/`--` 只在 ZCP3/ZBIN 支持（legacy 指针算术仍按既有规则带 `文件:行:` 明确拒绝 `指针算术/下标只在 ZCP3/ZBIN 后端支持`）；显式强转写回两个后端都可用。回归见 `Toolchain/obr-type-alias-constptr.test.mjs`、`Toolchain/obr-multilevel-pointer.test.mjs` 与 `Toolchain/obr-backend-matrix.test.mjs` 的 `const_pointer_readonly` / `const_pointer_arithmetic` / `multilevel_pointer` 行。

### 多级指针（T** / T***）

- 语法与表示：`T` 后可连续写任意多个 `*`（至少支持 `T**`、`T***`；词法 `**` 在类型位按两个 `*` 计）。统一表示为 `TypeKind::Ptr` + `ptrDepth`（层数，`0` 按一层兼容）+ 基点 `pointee/typeName` + `constPointee/volatilePointee`；一层与旧表示/输出完全一致。`sizeof`/`alignof` 任何层指针仍为 64 位槽/8 字节自然宽度；类型文本、重载、接口签名与 mangle 使用层数文本（`long*` 旧文本不变，`long**`/`long***` 区分并稳定）。
- 解引用与地址：`*pp` 产生 `T*` 左值，`**pp` 产生 `T` 左值（任意层同理），支持读/写/复合赋值/`++`/`--`/`out`/`ref` 实参；`&p`（`p` 为 `T*`）得到 `T**`；`&` 支持已有变量/指针变量/字段/下标/`*p` 左值形状（定长数组整值、span 整值仍拒绝；类引用/接口/集合/回调/闭包变量的既有 `&` 地址字用法继续兼容，仅作地址字传 span 或转整数，不开放为可声明的多层指针目标）。`null` 可赋给任意层指针，`==`/`!=` 支持同点同层指针互比与 `null`，不允许不同层或不同点类型隐式比较；整数/整数地址用显式转换 `(int**)地址`、`(long***)0` 进入指针，指针间显式转换保留（涉 volatile 仍限同点同层）。
- `const` 分层：前缀 const 作用到整条解引用链的最终目标 `T`；`const T**` 中 `*pp` 是中间指针槽（可写，类型 `const T*`，即 `*pp = &x`/`*pp = cp` 这类安全赋值允许，但 `**pp` 读写被拒并报 `只读指针指向的值不能修改`；`**pp` 作 out/ref 实参也被拒）；`const T**` 不能隐式接收 `T**`（报 `可写多层指针不能隐式转成只读多层指针，要显式转换`），`const T**` 也不能隐式退回 `T**`；显式 `(const T**)`/`(T**)` 强转作为低层逃逸通道。`const volatile T**` 与 `volatile const T**` 归一化为 `const volatile T**`。
- `volatile` 分层：`volatile T**`/`volatile T***` 采用链式 volatile——沿解引用链每一层的读写（含中间指针槽与最终 `T`）都按 volatile 访问发射（保守且不静默丢 volatile；legacy 用 `vld.`/`vst.`，ZCP3 前端/块降级同样不优化 volatile 面）；`volatile` 与普通指针（含多层）隐式互转仍按既有规则拒绝，显式转换只在同点同层放行。
- 目标限制：一层保留既有规则（`string*` 支持；`class` 名本身是指针、`interface` 本身是引用、`void`、集合、`span`、`fn`/`closure` 拒绝；`array[T]*`/`array[T,N]*` 拒绝）。二层及以上只接受标量/结构体/`@Packed struct`/union/枚举作为最终目标；`string**`、类/接口多层、集合/span/fn/closure、`void` 均带 `文件:行:` 明确定位拒绝（如 `多级指针不能指向 string`），不会静默放行。结构体/@Packed/union/类字段、集合元素/键值、`span[T**]`、`array[T**, N]`、泛型实参、fn/closure/interface 签名、out/ref/reference 均支持多层指针。
- 泛型/别名：泛型参数 `T` 替换为指针时，模板文本 `T*`/`T**` 按层数合并（`T=long*` 的 `T*` 得 `long**`，`T**` 得 `long***`），`sizeof(T*)`/`sizeof(T**)` 恒按指针槽宽 64 计算；别名直接写 `using PP = long**;` 可用，旧别名指针再拼 `*` 仍按旧诊断拒绝。
- 后端/工具链：多层解引用、读写、`&`、out/ref、字段/集合/泛型/fn/interface 在默认 ZCP3/ZBIN 与 `--legacy` 一致；多层指针算术/下标（外层步长 8 字节：`pp + n`、`pp[i]` 返回 `T*`、`pp[i][j]`、`pp - qq`、`++`/`--`/`+=`/`-=`）只在默认 ZCP3/ZBIN 支持，legacy 按既有规则带定位诊断拒绝，不按位地址静默计算。对象/归档/链接/共享库/驱动/调试侧车按新层数签名与确定性路径工作。回归见 `Toolchain/obr-multilevel-pointer.test.mjs` 与矩阵 `multilevel_pointer` / `multilevel_pointer_arithmetic` 行。

`__zap__ {` 与 `}` 之间的每一行原样成为 ZAP。`load.64` / `store.64` 的立即数若正好是 0 号核心的帧指针字 `70729728`，编译器换成当前布局的帧指针字：`-pie` 用用户窗口，`-slot` 用该核心的槽。其它立即数不动。`export deRfun` 的标号把函数名里的 `::` 写成 `_`，`__zap__` 里可以 `call` 这个标号。普通 Obr 调用仍按函数解析。`lea r目的, r基址, 位移` 是没有变址的寻址，目的等于基址加上这个位移，位移要放得进有符号 32 位；它和五操作数的 `lea` 是同一条处理器指令。`aidx r结果, r数组, r下标` 是数组元素位地址，客程序可以写。成功时结果是数组加 64 再加下标乘 64。空指针停机。越界不写元素地址：不带第四个立即数时 `rax` 为 -1 并停机；写成 `aidx r结果, r数组, r下标, 1` 时 `r1` 为 1 并继续，成功时 `r1` 为 0，结果不能是 `r1`。普通数组下标发出这条指令，不再 `call obrcidx`。有 `try` 或 `@Fails` 接住时用带 `1` 的形式，失败再走原来的失败对象。列表下标仍是 `obrlidx`。`main` 没有参数、函数体又只有一条 `__zap__` 时，这段指令原样放在开头，没有 `call main` 和栈帧。带 `array[string]` 的 `main` 不走这条捷径。这段 `__zap__` 里 `call` 到的标号、导出符号和被取地址的函数仍会输出。

头文件里名字与参数和下面这张表一致的声明，调用时收成一条已有指令，不建栈帧，也不能再写函数体。名字相同但参数或返回类型不同的仍是普通函数，可以写函数体。一致的声明有：`gpu::box`、`gpu::text`、`gpu::align`、`gpu::paint`、`gpu::glyph`、`gpu::character`、`gpu::drop`、`gpu::compose`、`gpu::present`、`gpu::accel`、`port::state`、`port::char`、`query`、`xchg`、`bulk`、`carry`、`offer`、`halt`、`obr::os::schedule`、`obr::os::slice`、`obr::os::pass`、`obr::os::take`、`obr::os::svc`、`obr::os::bound`、`obr::os::gate`、`obr::os::release`、`obr::os::yield`、`obr::os::dwell`、`obr::os::mmap`、`obr::os::munmap`、`obr::os::core`、`obr::os::install`、`obr::os::admit`、`obr::os::hertz`、`obr::os::capture`、`obr::os::restore`、`obr::os::attach`，以及 `memory::loadOctet`、`memory::load16`、`memory::load32`、`memory::load64`、`memory::loadFloat32`、`memory::loadFloat64`、`memory::storeOctet`、`memory::store16`、`memory::store32`、`memory::store64`、`memory::storeFloat32`、`memory::storeFloat64`、`memory::hertz`、`memory::metric`、`memory::move`、`memory::spread`、`memory::repeat`、`memory::span`、`memory::scan`、`memory::scanv`、`memory::compare`、`memory::sum16`。`__zap__` 还可以写 `prod`、`mac`、`wxor`：64 位字的学校乘法、标量乘加和按字异或。客程序写得出这三条，编译器原样发出。字数上限分别是 32、4096、4096；个数为 0 返回 0，非法个数返回 -22，一条指令做完再回到调度。除 `memory::loadFloat64` 返回 `double`、`memory::storeFloat64` 的第一个参数是 `double`、`gpu::accel` 的后四个参数是 `double` 以外，参数都是 `long`。读出的数在 `r0`，地址在 `r1`。写入时值在 `r0`、地址在 `r1`，对应 `sti` 的值、地址顺序。`memory::move(long to, long from, long count): long` 收成 `move r0, r1, r2, r3`，把 `from` 起的 `count` 个八位组一次搬到 `to`。`count` 为 0 时返回 0；为负或大于 268435456 时返回 -22，且不写存储。正数一条指令搬完并返回这个个数，搬完停在下一条。客程序调用这个声明就能写出这条指令。`memory::spread(long cells, long attrs, long src, long attr, long count): long` 收成 `spread r0, r1, r2, r3, r4, r5`。`src` 起的每个八位组写成 `cells` 上的 32 位，同一个 `attr` 写成 `attrs` 上的 64 位。格子步长 32 位，属性步长 64 位，源步长 8 位。`count` 为 0 返回 0；为负或大于 268435456 返回 -22，并且不写存储。正数一条指令做完并返回这个个数。客程序调用这个声明就能写出 `spread`。`memory::repeat(long to, long value, long count): long` 收成 `repeat r0, r1, r2, r3`，把 `value` 的低 8 位写到 `to` 起的 `count` 个八位组。`count` 为 0 返回 0；为负或大于 268435456 返回 -22，并且不写存储。`memory::scan(long address, long count, long mode, long state): long` 收成 `scan r0, r1, r2, r3, r4`。按 `mode` 扫一段八位组：0 数行、1 数词（`state` 最低位是在词状态）、2 数最长行（`state` 是当前行长度）、3 数 UTF-8 标量、4 数不可打印八位组、5 数指定八位组。返回值的打包方式见 `ZerOS-PRO/Hardware/Memory/memory.mr`。个数为 0 返回 0；个数为负、大于 268435456 或 mode 不在 0..5 时返回 -22，不读存储。`memory::scanv(long address, long count, long state, long needle): long` 收成 `scanv r0, r1, r2, r3, r4`，按 `ZerOS-PRO/Hardware/Memory/memory.mr` 里的 12 字状态一次统计行、词、最长行、UTF-8 标量、不可打印八位组和 needle 命中；成功返回 0，非法 UTF-8 返回 -22，计数越界返回 -75，失败不改状态。`memory::compare(long left, long right, long count): long` 收成 `compare r0, r1, r2, r3`，按无符号八位组字典序比较两段 `count` 个八位组，相等返回 0，`left` 较小返回 -1，较大返回 1；`count` 为 0 返回 0，为负或大于 268435456 返回 -22，不读存储；地址未按 8 位对齐时停机。`memory::sum16(long address, long count, long seed): long` 收成 `sum16 r0, r1, r2, r3`，把 `address` 起的 `count` 个八位组按大端 16 位字累加到无符号 64 位 `seed`（末尾奇数字节作为高八位、低八位为 0），所有 16 位字与进位回卷折叠后返回 0..65535；`count` 为 0 返回 `fold16(seed)`，为负或大于 268435456 返回 -22，不读存储；地址未按 8 位对齐或越界时停机。`memory::span(long address, long count, long low, long high): long` 收成 `span r0, r1, r2, r3, r4`，从 `address` 起数连续落在 `low` 到 `high` 闭区间里的八位组，最多 `count` 个。`low` 或 `high` 不在 0 到 255，或 `count` 非法，返回 -22。`low` 大于 `high` 或 `count` 为 0 返回 0。客程序调用这两个声明就能写出 `repeat` 和 `span`。`memory::loadFloat32` 读回的是二进制 32 的位型，仍放在 `long` 里。`inbox(long* word): long` 发出 `inbox`，把读到的字写进指针，返回是否读到。`obr::os::dwell(long milliseconds): void` 发出 `dwell r0`。寄存器里的毫秒必须是 `0` 至 `1000`，等待时核心保持执行中。`obr::os::mmap(long port, long handle, long length): long` 发出 `mmap r0, r1, r2, r3`，返回的起始位地址在 `r0`。`obr::os::munmap(long address, long length): void` 发出 `munmap r0, r1`。客核心执行这两条失败。六个输入的 `gpu::box` 把新编号放进 `r6` 再拷回 `r0`，因为 `r0` 到 `r5` 已被输入占满。`gpu::accel(long op, double a, double b, double c, double d): long` 同样把结果放进 `r6` 再拷回 `r0`，发出 `gpu.accel r6, r0, r1, r2, r3, r4`。`gpu::character(long x, long y, long code, long foreground, long background): void` 发出 `gpu.character r0, r1, r2, r3, r4`，直接改帧上的 8×8 字形。整数字面量配到 `double` 参数时先 `itof`，不再把整数本身当成位型。`char` 可以加宽成 `int` 或 `long`，用来把字符交给 `gpu::glyph`。寄存器之间的拷贝用一条 `or rD, rS, rS`。帧基址还在 `r4` 里时不再从固定地址重读。立即数和不会冲掉 `r1`–`r3` 的参数直接放进指令用的寄存器。常量指针直接用 `load` / `store` 的绝对地址，不再先放进栈槽再间接读写。只被调用一次、不递归、不含 `__zap__` 的函数在那一处展开，不再另外输出一份函数体。没有循环、没有 `goto` 和标号、没有 `static`、调用不超过 96 处，连同嵌进去的小函数合计不超过 8 条语句的，每次调用都展开。更长或带循环、又被调用多次的，只输出一份，调用处用 `call`。`main` 和 `export` 的函数始终输出。

`struct 名字 { 字段; }` 是值。每个标量字段占 64 位，嵌套结构体就地排开，局部变量是连续栈槽，未写的字段为 0。`变量.字段` 按偏移读写。整份赋值和初值按值拷贝（右边可以是变量、字段、下标或调用结果），拷贝后互不影响。参数展平成字传入（超过 6 个字的部分走软件栈），返回走隐藏目的槽（返回一份拷贝；legacy 后端接口方法不能返回结构体，ZCP3 接口方法可以按值返回结构体，含 `Iterable.next()` 的聚合元素）；集合元素存装箱副本，取回再拷一份（键不能是结构体）。三元表达式不能选结构体值，结构体之间不支持 `==`。结构体没有方法、不能继承、不能 `new`、不能 `static`，也不能把自身嵌进自身。`结构体*` 是指针，字段写成 `指针.字段`。类字段不能内嵌结构体。`@Packed` 把布局改成字节密度（字段按值自然宽度连续摆放、无填充），`union` 是成员全在偏移 0 的裸重解释值——两套布局的规则、可用成员与两种密度的分工见下面「packed 结构体与 union」。

`enum 名字 { 甲, 乙 = 4 }` 的底层类型默认是 `int`。`enum 名字: long { 甲 }` 的底层类型是 `long`；也可写 `enum 名字: ushort / uint / ulong { ... }`（`usize` 等价 `ulong`，`isize` 等价 `long`），无符号底层枚举值按对应 16/32/64 位无符号范围检查，`int` 枚举仍拒绝直接写无符号字面量常量（`int 枚举不能写无符号常量`）。没写的值从 0 递增。`= 值` 是常量表达式（字面量、`名字::值`、本枚举里更早的裸名值、`sizeof` / `offsetof` / `alignof` 与它们的常量运算），解析期存初始化式、Sema 按声明序折值；跨枚举引用先折被引用的枚举（DFS），成环报「枚举值循环引用」。`int` 枚举不能直接写 `L` 后缀的 long 字面量，也不能超出 `int`。枚举值表达式不引用文件级 `const`（枚举先于常量求值）。`名字::值` 是这个整数常量，编译期变成立即数。同一枚举可以互相赋值；枚举可以赋给相同或更宽的整数；不同枚举不能互相赋值。目标类型是枚举时不接受隐式整数：赋值、初值、实参、返回、`switch` 的 case 和集合元素都要写 `名字::值`，或显式转换 `(枚举名)表达式`。`(枚举名)表达式` 按底层整数转换，结果带着枚举名；同宽度的 `long` 枚举转换不增加指令。`+` `-` `*` `&` 以及紧跟着的 `(` 仍是括号。`fail.of` 的状态是整数，整数和枚举值都可以传。

`for (初始; 条件; 步进) 语句` 和 `while` 一样，`continue` 先做步进。`for (var[类型] 名字 in array/list/set/map/span/string)`、`for (类型 名字 in array/list/set/map/span/string)` 或 `for (已有变量 in array/list/set/map/span/string)` 先求值集合一次。`array`/`list` 按下标遍历，空集合直接跳过；`string` 按 Unicode 标量从 0 走到 length-1，循环变量必须是 `char`，空串不进循环体，按进入时的长度走完。`continue` 进入下一次下标，`break` 跳出循环。array 长度固定，元素写入对后续迭代可见；list 在循环开始时记下长度，循环中 push 不扩展本次遍历，pop 等缩短后按当前长度提前结束，不越界。set/map 按后端当时的内部存储顺序遍历（legacy 扫描哈希槽并跳过空槽与墓碑，ZCP3 扫描紧凑槽数组），这不是排序 API；入口记下初始元素个数，set 的 add 或 map 的 put 触发 rehash/扩容不扩大本轮可产出键数的上限，remove 或逐项删除清空会按当前元素个数提前结束，每轮重读当前容量与槽指针，不保留扩容前地址。map 没有单独 clear 原语，逐项 remove 即清空。遍历中增删可能改变后续看到的成员与顺序，不承诺仍恰好访问原集合每项。`for (K key in map)` 只遍历键，值由用户在循环体中通过 `map[key]` 获取；map 的值类型不参与循环变量匹配。循环变量是元素/键的值或引用拷贝，改写标量副本不会写回集合；set 的元素类型和 map 的键类型必须精确一致，包括枚举名、指针点类型、volatile、类/接口名和 fn 签名，struct/union/span 聚合键明确拒绝。`span[T]` 在入口快照 data/count，负 count 和空切片不进循环；每轮按元素类型精确读取并复制到底层元素值对应的循环变量，改写源 span 头不改变本轮地址与长度，底层元素写入对后续迭代可见。类或接口实现 `Iterable`（`hasNext(): boolean`、`next(): 元素类型`）时，`for-in` 改用 `hasNext`/`next`，每轮重新调用，body 内修改迭代器状态会影响后续迭代；`Iterable` 需要 `#VERSION 2`，没有泛型时 `next` 通常返回 `long`。ZCP3 的类接收者和 `Iterable` 接口接收者还支持 `next()` 返回 struct、`@Packed struct`、union 或 span：结果经隐藏目的槽返回，每轮按值复制到循环变量，修改循环副本不会回写隐藏返回块或迭代器源值；聚合类型的种类和名称必须完全一致，span 的元素类型也须一致。legacy 后端仍拒绝接口聚合返回。`break`/`continue` 与循环体每轮 defer、析构的 LIFO 规则不变，array/list/set/map/span/string 的遍历规则不变。循环变量类型必须和元素类型一致；null 集合是运行时错误。字符串空引用的 for-in、下标和 `sub` 也停机。正例是 `examples/string-span.obr`；变量不是 char 见 `examples/bad-string-for.obr`；没接住的越界见 `examples/string-sub-halt.obr`。`switch` 的选择子是整数、枚举或 `string`。整数或枚举的 `case` 必须是整数/枚举且不能重复；`string` 的 `case` 必须是字符串字面量或 `const string`，按标量内容命中，内容重复编译失败。最多一个 `default`。选择子是枚举时，case 要写成同一个枚举的 `名字::值` 或 `(枚举名)表达式`。字符串 `switch` 用内容比较链，不生成跳转表。正例是 `examples/string-eq.obr`；`examples/bad-switch-string.obr` 编译失败。空 case 共享下一段 case/default 体；非空 case 执行完默认跳出，不隐式 fallthrough，需要时写 `fallthrough;`。`break` 跳出最近循环或 switch，`continue` 只作用于循环。原生映像里，4 个以上 case 且范围不超过 256、密度不低于一半的整数 switch 生成 `switch.table` 跳转表；空洞、越界和没有 `default` 的情况都落到默认目标。链接程序、`-pie` 和 ZPB1 回退仍生成比较链。`class` 里可以写字段和 `deRfun`。`class 派生 : 基类` 把基类字段放在偏移 0，派生字段排在后面，所以一份派生对象也能按基类的字段位置来读。方法按变量声明的类型往基类找；没有 `@Overwrite` 的槽保持静态直呼，没有虚函数表开销。`@Overwrite` 写在派生类方法前声明覆盖基类同签名方法：基类链上必须有同签名方法（参数类型序列、返回类型完全一致，含指针指向），否则报「覆盖签名不一致」或「没有可覆盖的方法」；需要 `#VERSION 2`，只能写在类方法前。槽里有一个覆盖后，解析到这个槽的调用（含方法内裸调用、具体类型调用）都按对象头 class ID 走方法表派发（原生映像 `itable.call`，链接程序和 `-pie` 回退 class ID 比较链），进最深的覆盖实现；同槽同签名的未标注方法按最近实现进表（C++ 虚函数语义）。`@Destruct` 标注析构方法（零参、`: void`、每类至多一个，不能同时 `@Overwrite`、不能写在构造上、需要 `#VERSION 2`）：带析构的所有权变量（`new` 直接初始化，绑定构造出来的那只对象，变量重赋值不转移所有权）在作用域退出和 `return` 时按 LIFO 析构，`break`/`continue` 跳出前也析构；**循环体是每轮的作用域**（体里的所有权变量每轮构造、每轮析构）；参数、别名、集合元素不析构。基类析构自动链（派生先、基类后，含提前 `return`；自己调基类析构报「析构不能自己调用基类析构」）；按对象头 class ID 动态派发，基类引用装派生对象时跑派生析构。带析构变量的函数里不能写 `goto`。没有析构的类型零代码。任务被放弃（`await` 后不再继续）时由映像里的 `__dtor_sweep` 清扫入口析构（清扫后正常任务退出；运行时放弃任务时把恢复 PC 换到该入口，不占任务结构）。清扫入口的标号由映像入口单元写在 kUi+158 单元；运行时放弃清扫时（reap 变体，放回 普通槽+256 的槽号）从该槽的私有字节取这个标号换恢复 PC，不从活窗口按地址读——同核共享换回后窗口那一格会被另一任务的私有整份替换盖住。没有析构记录的映像没有入口：变体保持停机、摘掉程序，下一次扫表按「清扫已停」收尾。`fail` 是内置失败值对象（`code`/`cause`/`note`，`fail.of(状态[, 备注])` 构造，同名局部变量可遮蔽）；`@Fails` 标注可失败函数（不能标析构；接口方法、构造可标——接口实现失败性须一致，基类构造可失败时派生构造也要标，需要 `#VERSION 2`）；`throw`/`try { } catch (fail e) { }`/`f()?` 降级为普通早退和 goto。失败归宿：最近的 try 跳 catch（原样绑定）；否则沿返回通道上抛（跨帧包装原因：code 沿用、cause 指向子失败，throw 的失败值原样出本帧）；否则未接住即终止（rax = -code）。`?` 必须有归宿，后面紧跟 `; ) ] , } :` 才是传播（表达式中间要括号）；可失败构造的 `new` 也是可失败操作。构造失败时销毁已建成的基类链（自类不析构）；构造里 try 接住则建造照常完成。容器错误是同一种失败：越界 code=1、空弹出 code=2、缺键 code=3（版本 2，`get` 与 `m[k]` 相同）；除零、地址错误仍停机。失败路径析构照跑。类/接口引用的 `==` 是引用相等、可与 null 比较。`public`/`private` 可写在类/结构体成员前（缺省 public，存量行为不变）；`private` 真实检查访问——只有声明类自己的方法能碰，`@Friend(类名[, 类名...])` 写在类声明前（授权整类）或成员前（授权该成员）授权别的类，未授权访问报「访问私有成员 类::成员」（含派生类碰基类 private、自由函数、private 构造的外部 new）；friend 不继承，列出的必须是类。泛型（单态化）：`class Name[T]`、`deRfun name[T](...)`（顶层函数与类方法均可），`Name[int]`/`new Name[int]()`/`name[int](...)`/`对象.f[int](...)` 显式实例化，`class Sub : Base[int]` 可作基类；泛型接口 `interface I[T]`（`implements I[int]`，泛型类可 `implements I[T]`）；约束 `T : 基类或接口`（不满足报「泛型实参不满足约束」）；每个实参组合一份实例，实例即普通类/函数/接口。接口方法不能自带类型参数。派生类引用可以直接当基类引用用（赋值、返回、实参、集合元素四处都隐式加宽）；拿基类引用取回派生对象必须写 `(派生类*)引用`，运行时按对象头 class ID 检查，检查失败停机、`rax` 是 -1。`class C : A, B` 会拒绝，因为两个基类不能同时从偏移 0 开始。`new 类名(参数)` 在堆上分配并把全部字段清零。类里同名的 `deRfun` 是构造，清零后按参数调用；没有构造时只能写 `new 类名()`。构造链按明确规则跑：派生构造的第一条语句写 `基类(参数)` 显式链式调用直接基类构造（写在别的位置报「基类构造必须是派生构造的第一条语句」，调祖父构造报「构造链只能调用直接基类的构造」）；漏写时自动调用基类无参构造，沿链逐级先基类后自己；基类有构造但没有无参构造时报「派生构造没有调用基类构造，基类也没有无参构造」。类没有自己的构造时 `new` 只分配清零，不跑构造链。构造不能被 `@Overwrite` 覆盖。字段按 64 位排列。`对象.字段` 读写字段，`对象.方法()` 把对象当作第一个参数。类方法里写字段名，就是在写这份对象。`@Callfun(文件.obr)` 只允许列出的源文件调用；`@Callfun(!*)` 禁止用户代码调用；不写则谁都能调。`async deRfun` 里才能写 `await 调用()`。调用完成后发出已有的 `yield`，这颗核心停在下一条，停止原因是 1，寄存器、栈和 `r0` 里的返回值都留着。监督核再按时间片把它调度回来。这些都落成已有 ZAP，没有新的 CPU 指令。

`#VERSION` 可以不写；不写时用 `obrc -version`，缺省 `2`。显式的 `1` 或 `2` 不能高于 `-version`。同一个编译单元不能混用 1 和 2。`#LINK` 用 `/` 或 `/文件名.obr` 限制跨文件调用，按调用方的文件名匹配，行尾的回车不参与匹配。未写初值的局部变量置 0。`undefined` 可以赋给基础类型，布尔上下文为假；`null` 在布尔上下文为假。`static` 变量只在第一次执行到声明时赋初值，之后保持原值。指针可嵌套到任意层（`int**`、`long***` 等），每层指针值都是一个 64 位 ZMP1 线性位地址；多层语义见「多级指针（T** / T***）」。

## float32 与 long double（批次 1B）

Obr 新增两个只在默认 ZCP3/ZBIN 后端提供的真 IEEE 浮点类型：

- 语法与文本：`float32` 单记号，`long double` 两记号；字面量后缀 `F32`/`f32` 与 `LD`/`ld`；不带后缀浮点仍是 `float`/`double`（真 binary64，既有 ABI 不变）。十进制字面量支持 `e/E` 指数，解析与常量折叠用真实目标精度并最近偶数舍入。
- 布局/ABI：`sizeof(float32)=32`、`alignof(float32)=32`，packed 字段宽 32 位，`span[float32]` 与 `float32*` 步长 4 字节；普通局部/参数/普通结构体字段占 1 个 64 位槽，值只保留低 32 位规范位型且高 32 位清零。`long double` 为 binary128（16 字节）：`sizeof(long double)=128`，按 Obr 两字值规则 `alignof(long double)=64`，packed 字段宽 128 位，`span[long double]` 与 `long double*` 步长 16 字节，普通结构体字段占 2 个 64 位槽，参数按两个 64 位字传递，返回走隐藏目的槽 ABI；低字在前、高字在后。
- 语言支持：类型别名、`const` 常量与结构体常量、重载、泛型函数/类、`namespace`/`using`、接口、`fn` 函数指针、闭包、调试侧车、`sizeof/alignof/offsetof`、显式转换、四则运算、比较、复合赋值、`++/--`、一元 `+/-` 与 `!`、三元表达式、局部/参数/返回、结构体、`@Packed` 结构体、union、数组、列表、`span`、指针、`set[float32]`、`map[float32, T]`（含 `long double` 值）均支持；提升顺序 `long double > double > float > float32 > long > int`。
- 拒绝/限制矩阵：`--legacy` 对新类型（含类型、字面量、函数签名/别名）一律带定位诊断拒绝（`float32/long double 只在 ZCP3/ZBIN 后端支持（-legacy 不支持）`）；`float32`/`long double` 的 `%` 与 `**` 编译期拒绝；`long double` 类字段、`set[long double]`、`map[long double, ...]` 键、`static long double`、`volatile long double*` 明确拒绝；`switch` 的 `case` 仍只接受整数常量；`map` 下标仍只支持 `=`；ZCP3 的 `span` 下标支持复合赋值/`++`/`--`（legacy 的 `span` 下标复合赋值仍拒绝）；`@Packed` 结构体的常量聚合字面量沿用既有拒绝规则（运行时字段赋值支持）。`long double` 的 map 值为支持的聚合装箱值。
- 运行语义：binary32/binary128 最近偶数舍入、保留次正规数和有符号零；NaN 结果规范化（binary32 `0x7fc00000`、binary128 `0x7fff8000000000000000000000000000`）；比较有序（NaN 的 `==`/`<`/`<=` 为假，`!=` 为真）；浮点除零不陷入；浮点转有符号整数向零截断，NaN/非有限 INVALID，越界 OVERFLOW；转无符号拒绝负数/NaN/非有限与越界（OVERFLOW/INVALID）。
- 硬件/协议：ZCP3 新增 `f32op`（54）与 `f128op`（55，D/A/B 为连续寄存器对基址且 ≤62），子操作和字段约定见 `Documents/Protocol/PhysicalHardware/Cpu/ZCP3.md`、`InstructionRegistry.md` 和 `CallingConvention.md`；旧 `fadd/fsub/fmul/fdiv/flt/itof/ftoi` 的 binary64 语义与 ABI 保持不变。旧 ProgramBinary/ZPB1 路径同步支持文本/编码 `f32op`/`f128op`，快速路径不支持时回退到解释路径。
- 回归：`Toolchain/obr-float-types.test.mjs`、`Toolchain/obr-backend-matrix.test.mjs` 的 `float32_long_double` 行，以及 ZCP3 硬件 `zcp3-exec.test.mjs` 的 54/55 指令语义测试。

## 内联定长数组 array[T, N]（方向 A）

`array[T, N]` 是内联定长数组值类型（N 必须是正整数整数字面量；多维写成嵌套 `array[array[T, M], N]`，行主序连续），与堆集合 `array[T]` 的引用语义、`new array[T](n)` 和下标规则分开。

- 布局：元素按真实布局字节步长连续排列（标量/指针/枚举按自然宽度，普通 struct `words×8`、`@Packed struct`/union `bits/8` 向上取整，float32 4、long double 16，嵌套定长数组按内层数组补齐后的存储字节数），元素之间无额外填充；整个数组值按 64 位字补齐。`sizeof(array[int, 4])` 是补齐后的存储跨度（位，128），`alignof` 是元素自然宽度（位），`offsetof` 是普通结构体字段的 64 位字槽位偏移。
- 元素类型：标量、指针、枚举、普通 struct、`@Packed struct`、union 或嵌套定长数组；string/堆集合/接口/fn/closure/span/void 拒绝。局部变量/参数/返回值/普通结构体字段/嵌套数组/array、list 元素与 map 值按值拷贝，不分配堆对象、无 GC、无对象头；类字段、union 成员、`@Packed` 结构体字段、`static`、局部 `const`、`new array[T, N]`、整值取址和 `array[T, N]*` 明确拒绝（无数组字面量）。
- 下标/遍历：`a[i]` 读/写/复合赋值/`++`/`--`/`out`/`ref` 实参，常量与变量索引都支持；`length(a)` 返回 N；for-in 每轮复制元素值。负索引或 i≥N 是失败值 `code = 1`（try/@Fails 接住，未接住沿用既有失败链），定长数组无空引用、N 必须大于 0。
- 指针/切片互操作：`&a[0]` 返回首元素地址，可交给指针算术/解引用、`const T*` 和 `span[T](&a[0], N)`；嵌套数组用 `&a[i][0]`。别名、泛型、namespace/using、结构体字段、集合元素、对象/归档/链接、驱动和调试侧车兼容。
- 后端：默认 ZCP3/ZBIN 完整支持；`--legacy` 对声明、字段、参数/返回和 `sizeof`/`alignof`/`offsetof` 带 `文件:行:` 明确拒绝（`定长数组 array[T, N] 只在 ZCP3/ZBIN 后端支持（--legacy 不支持）`），不静默错算。回归见 `Toolchain/obr-inline-array.test.mjs` 与矩阵 `inline_fixed_array` 行。

## 值元素切片 span（方向 B）

`span[T]` 继续是两字值类型（元素字节地址 + 元素个数），ZCP3 起元素步长按真实布局字节宽度，支持 `span[Struct]`/`span[@Packed struct]`/`span[union]`/`span[long double]`/`span[float32]` 以及所有既有定宽标量、指针、枚举和 `fn(...)` 元素。

- 步长：byte/boolean 1、short/ushort 2、int/char/uint/float32 4、long/ulong/float/double/指针/fn 8、long double 16、普通 struct `words×8`、`@Packed struct`/union `bits/8` 向上取整、枚举取底层宽度。
- 读写与值语义：`s[i]` 读/写/复合赋值/`++`/`--`/`out`/`ref` 实参；值元素 `s[i]` 按值读出（修改副本不回写底层），`s[i].field = v`、字段复合赋值/`++`/`--` 直接回写底层，`s[i] = v` 整值回写同一类型；`s.sub`、`.data`/`.count`、for-in 按真实步长工作，for-in 每轮复制值，底层写入对后续迭代可见；下标/子切片越界是失败值 `code = 1`。
- 支持范围与后端：`span[T]` 元素类型只接受标量、指针、类引用、枚举、`fn(...)`，ZCP3 另外接受 struct、`@Packed struct`、union、long double、float32；string/集合/接口/void/定长数组/嵌套 span/closure 拒绝。ZCP3 接口/fn/closure 聚合签名可按既有规则收/返回 `span` 值；legacy 保持标量/指针/枚举/fn 切片与既有接口聚合拒绝规则，对新值元素类型和 span 下标复合赋值带 `文件:行:` 明确拒绝。回归见 `Toolchain/obr-span-value-elements.test.mjs` 与矩阵 `span_value_elements` 行。

## 元组与标准值类型 Option/Result（批次 3A）

元组语法 `tuple[T1, T2, ...]`（至少两个元素，允许异构类型与嵌套），构造表达式 `(e1, e2, ...)`（至少两项，从左到右各求值一次；单元素 `(e)` 仍是括号表达式），并支持 `var (a, b, ...) = expr;` 元组解构（RHS 求值一次、按值复制到当前作用域多个变量）。两者和 `Option[T]`、`Result[T, E]` 都由内联聚合值承载（合成 struct 布局；无堆分配、无 GC、无对象头），复用既有结构体值通道完成按值复制、参数展平、隐藏目的槽返回、结构体字段、数组/list/map 值、泛型、别名、namespace/using、闭包/函数指针/接口聚合签名。`tuple`/`Option`/`Result` 只按类型位的 `名字[` 形态识别，不作为无条件保留字。

- 布局：元组每元素占连续 64 位字槽（long double/span/closure 两字，普通 struct/`@Packed`/union/定长数组按自身存储跨度），`sizeof` 为字槽跨度（位），`alignof` 为元素最大自然宽度（位）。`Option[T]` 为 tag 字 + `T` 存储，`Result[T, E]` 为 tag 字 + `T`/`E` 存储（tag 0=None/未初始化，1=Some/Ok，2=Err），payload 的多字值完整复制。类字段、union 成员、`@Packed` 字段、`static`、`const`、集合键沿用结构体聚合的拒绝/限制口径。
- 访问：`t[i]` 只接受编译期常量下标（字面量/常量表达式），越界和负下标编译期定位拒绝，变量下标明确报「元组下标必须是编译期常量（当前只支持常量索引）」；支持读/写/复合赋值/`++`/`--`/`out`/`ref` 实参与 `&t[0]`，嵌套 `t[0][1]`，`length(t)` 折成 `int` 常量（可用于常量初值，不求值操作数）。元组解构 `var (a, b, ...) = expr;` 在 Sema 展开为透明块（RHS 先求值一次存入合成临时量，再逐字段按值复制初始化当前作用域变量；支持函数返回元组、嵌套聚合元素、块内遮蔽；数量不匹配、重复变量、非元组 RHS、static 解构带定位诊断）。元组不支持 `==`/`!=`，三元表达式不支持聚合值（同结构体）。
- Option/Result API：构造入口 `some(v)`（按 `v` 推断）、`none[T]()`、`ok[T, E](v)`、`err[T, E](e)`，或显式 `Option[T]::Some(v)`、`Option[T]::None`、`Result[T, E]::Ok(v)`、`Result[T, E]::Err(e)`（别名同样支持 `Alias::Variant`）；`some`/`none`/`ok`/`err` 仅在无同名用户函数时作为内建构造入口，`ok`/`err` 需要显式类型实参。判定 `isSome()/isNone()/isOk()/isErr()`；安全取值 `unwrapOr(default)`、`unwrapErrOr(default)`；可失败取值 `unwrap()` 对 Option None 使用失败值 `code = 5`、对 Result Err 使用 `code = 6`，`unwrapErr()` 对 Result Ok 使用 `code = 7`。失败取值只走既有 `try`/`catch (fail e)`/`@Fails`/未接住终止链（`rax = -code`），需要 `#VERSION 2`；判定和安全取值在版本 1 也可用；未初始化 Result 两个判定均为假，未初始化 Option 视为 None。
- 后端：默认 ZCP3/ZBIN 与 `--legacy` 都支持普通聚合元组和 Option/Result（含结构体/元组/union/集合引用 payload、泛型/别名/namespace/对象归档链接）；float32/long double/定长数组/span/fn/closure 等 payload 和接口/fn/closure 聚合签名遵循既有双后端能力边界，legacy 对 float32/long double payload 带定位拒绝，接口聚合返回、聚合 fn 签名和 closure 保持既有拒绝规则，不静默错误。实现新增 `sema/CheckerValue.cpp`（合成类型/布局、构造与方法助手、失败帮手排队）；回归见 `Toolchain/obr-tuples.test.mjs`、`Toolchain/obr-option-result.test.mjs` 与矩阵 `tuple_values` / `option_result_values` / `tuple_float_long_double`。

## 复数 complex[T]、定点 fixed[F] 与向量 vector[T, N]（批次 3B）

三者在编译器/语言层实现为内联值类型（无堆分配、无 GC、无对象头），默认 ZCP3/ZBIN 完整支持；`--legacy` 对声明、表达式、别名、字段/参数/返回、`sizeof` 等带 `文件:行:` 明确拒绝（`complex`/`fixed`/`vector` 各自定位消息），不静默错算。实现新增 `sema/CheckerComplex.cpp`（构造、方法、compound 重写与 complex 助手生成）、`zcp3/Zcp3Fixed.cpp`（64 位定点运行时助手与转换）、`zcp3/Zcp3Vector.cpp`（向量构造/下标/运算与 `vector` 块指令路径）。

### 复数 `complex[T]`

- 类型/精度：`complex[T]` 是二分量内联值类型，`T` 只接受 `float32`、`float`、`double`、`long double`；`float`/`double` 沿用既有 binary64 语义，`float32`/`long double` 复用真实 binary32/binary128 softfloat 运算（不偷偷全部用 double）。`sizeof(complex[float32]) = 128` 位、`alignof = 32`，`complex[float]`/`complex[double]` 为 128/64，`complex[long double]` 为 256/64（每个分量按普通结构体字段占用一个 64 位字槽，`long double` 占两槽）。
- 构造/访问：`complex[T](re, im)`、`complex[T](re)`（虚部 0）、推断形 `complex(re, im)`（要求两个分量同为同一浮点类型）、显式转换 `(complex[T])scalar`（虚部 0；整数/无符号/char/boolean 按标量转换进 T）。分量字段 `.re`/`.im` 可读写；方法 `.conj()`、`.real()`、`.imag()`；`.abs()` 因当前语言无平方根内建，带定位诊断明确拒绝（`complex::abs 暂不支持...`），不返回错误结果。显式转换到标量 `(double)z` / `(long)z` 等取实部并按既有标量转换规则截断；`complex[T]` 与 `complex[U]` 之间用显式转换（生成分量转换助手）。构造和转换只在显式类型/转换位置发生，不支持与实数隐式混算。
- 运算：同 `T` 的 `+ - * /`、一元 `+/-`、复合赋值 `+= -= *= /=`、`== !=`；`==` 按分量浮点相等（`+0` 与 `-0` 相等，任一 NaN 分量为假），`!=` 为相等取反（NaN 时为真）。不支持与实数/不同 T 隐式混算、`%`、关系比较、位运算、`++/--`、下标、三元、条件与 `abs()`。除法使用缩放 Smith 算法：NaN 分量按传播规则给出 NaN 结果；除数为 `0+0i` 结果为 NaN 分量；有限被除数除以含 `Inf` 分量的除数得到 0；`max(|c|,|d|)` 缩放后避免 `c^2+d^2` 溢出；乘法/加减按分量浮点 IEEE 语义。
- 集成：普通结构体字段、定长数组、堆 array/list/map 值、tuple/Option/Result payload、泛型、别名、namespace/using、fn/closure/接口聚合签名、指针/span、对象/归档/链接与确定性调试侧车；类字段、union/@Packed 字段、`static`、`const` 沿用结构体聚合限制。`sizeof/alignof/offsetof`（字段 `re`/`im`）按合成结构体布局折叠。回归见 `Toolchain/obr-complex.test.mjs` 与矩阵 `complex_values`。

### 定点 `fixed[F]`

- 类型/表示/布局：`fixed[F]` 是有符号 64 位原始值的标量值类型，F 是源文件整数字面量且必须在 `0..31`（Q(63-F).F 二进制补码），超范围/非字面量带定位拒绝；64 位标量槽，`sizeof/alignof = 64` 位，可放 packed 字段（64 位）、union 成员、span 元素、指针/指针算术（步长 8）、普通结构体字段、类字段（单字标量槽）、局部/参数/返回、array/list/map 值/键、定长数组、泛型、别名、namespace/using、fn/closure/接口签名和 static 局部；`const fixed`、`new fixed` 明确拒绝。
- 构造/转换：`fixed[F](expr)` 或 `(fixed[F])expr`；`fixed[F]::fromRaw(整数)` 直接给 64 位原始值；`x.raw()` 取回原始值 `long`。整数/无符号/char/boolean 转 fixed：`raw = 值 × 2^F`（低 64 位回绕）；float32/float/double/long double 转 fixed：缩放后按最近偶数舍入，NaN/非有限/超出有符号 64 位范围沿用既有 `ftoi` 失败行为；`fixed[F]` 转 `fixed[G]` 显式转换：升 F 左移回绕、降 F 按绝对值最近偶数舍入后再带符号；转整数/char 向零截断（`raw / 2^F` 有符号除法），转 boolean 为 `raw != 0`，转浮点按分量目标精度缩放 `raw × 2^-F`。
- 运算/舍入/溢出：同 F 的 `+ - * /`、一元 `+/-`、复合赋值、`++/--`、`== != < <= > >=`（按原始值有符号比较）；不同 F 或与实数隐式混算、`%`、位运算、`~` 定位拒绝。加减取负按 64 位补码回绕；乘法先把两个原始值取绝对值做精确 64×64→128 位乘积，再右移 F 位并最近偶数舍入，最后带符号并截断低 64 位（溢出回绕）；除法把 `|a| << F` 做 128÷64 长除法得到 64 位商与余数，按 `2*余数` 与除数比较最近偶数舍入，再带符号回绕；除数原始值为 0 触发与既有整数除法一致的 ZCP3 `sdiv by zero` 运行期故障/停机，不返回伪造值。
- 回归见 `Toolchain/obr-fixed.test.mjs` 与矩阵 `fixed_values`。

### 向量 `vector[T, N]`

- 类型/布局：`vector[T, N]` 是连续 lane 的内联值类型；T 只接受 `byte/boolean/short/ushort/int/uint/long/ulong/usize/isize/char/float32/float/double`（`long double`、指针、struct、fixed、complex、vector、string 等定位拒绝），N 是正整数整数字面量且限定 `2..16`，越界/非字面量定位拒绝。lane 步长 = 元素自然字节宽度（byte/boolean 1、short/ushort 2、int/char/uint/float32 4、long/ulong/float/double 8），连续存放无 lane 间填充；整值按 64 位字补齐，`sizeof(vector[T,N]) = ceil(N*stride/8)*64` 位，`alignof` 为元素自然对齐（8/16/32/64 位）。
- 构造/访问：`vector[T, N](e0, ..., eN-1)` 逐 lane 构造，或 `vector[T, N](scalar)` 广播单标量（实参数量必须是 N 或 1，分量按标量转换规则转成 T）；`v[i]` 读/写/复合赋值/`++/--`/`out`/`ref`/`&v[0]`，支持 `span[T](&v[0], N)` 与 `T*` 指针；`length(v)` 在 Sema 折成 `int` 常量 N；负索引或 `i >= N` 是失败值 `code = 1`（try/@Fails 接住，未接住沿用失败链停机 `rax = -1`）。按值复制、传参/返回、普通结构体字段、定长数组、堆 array/list/map 值、tuple/Option、泛型、别名、namespace/using、fn/closure/接口聚合签名；类字段、union/@Packed 字段、static、const、span 元素、set/map 键、整值取址、`vector[T,N]*`、`(vector[T,N])` 转换、vector 条件/三元、for-in 与向量 new 定位拒绝。
- 运算：同 T,N 元素级 `+ - * /`（数值元素；char/boolean 拒绝）、整数元素位运算 `& | ^ ~`、一元 `+/-`、复合赋值 `+= -= *= /=`、`== !=` 返回 `boolean`（全部 lane 相等为真；含 NaN lane 的浮点向量相等为假、不等为真）；关系比较、`%`、移位、逻辑运算、与标量或不同 T/N 混算定位拒绝。
- 后端/SIMD：默认 ZCP3/ZBIN 完整支持；`vector[int, N]`/`vector[uint, N]` 的二元 add/sub/mul/xor 生成既有已登记 ZCP3 `vector` 块指令（I=0/1/2/3，64 位描述符 `{base, N}`，目标用独立临时块与源完全分离，奇数 N 的尾部补齐清零；结果按 32 位补码回绕）；其余类型/运算按元素标量展开为现有指令序列。legacy 带 `文件:行:` 明确拒绝。回归见 `Toolchain/obr-vector.test.mjs` 与矩阵 `vector_values`。

## 程序入口参数

`deRfun main(): int` 仍是入口，能编、能跑。也可以写成 `deRfun main(array[string] args): int`。形参要么没有，要么恰好一个按值的 `array[string]`。多于一个、不是 `array[string]`、或带 `out` / `ref`，编译失败「main 要么没有参数，要么只有一个 array[string]」。同一个程序里名叫 `main` 的函数只能有一份。

有这个参数时，进入 `main` 之前的序言读任务窗口里已经放好的参数块，收成 `array[string]` 再调用。程序自己不写 home，也不 `import obr.sys`。界限用 `query(1, 8, core())`，和 `obr::sys::home` 一样。块的起点是界限加上 `65536 * 64`（512 KiB），和 `obr::proc::args` 一样，不另做布局。字 0 是个数，含程序名。每条长度在 `+256` 起、一条一个字。UTF-8 八位组从 `+16640` 起，相邻隔 8 位；下一条的起点是前面各条长度之和，和 `obr::sys::argLen` / `argPtr` 一样。`args[0]` 是程序名，后面是参数。块里的个数含程序名，所以没有额外参数时长度是 1。个数不在 0 到 128、某条长度为负、八位组总数超过 8192，或八位组不是合法 UTF-8 时停机。解开后是堆上的标量串：字 0 是标量个数，从 +64 位起每个标量 32 位。无参 `main` 不读这块，启动序列和以前相同。正例是 `examples/main-args.obr` 与 `examples/main-plain.obr`；`examples/bad-main-int.obr` 等形参不对的源文件编译失败。

## 出参 out / ref（M-C）

`deRfun stat(string path, out long kind, out long size): long`、`deRfun bump(ref long total, long by): void`：`out` / `ref` 是形参修饰词，`out` = 只写（调用前不必初始化）、`ref` = 读写（实参调用前必须已初始化）。**ABI 逐位等于 `long*` + `&x`**（一个地址字槽，与存量 `T*` 参数同槽互调，`&x` 交 `T*` 形参、`*p` 当 out/ref 实参都走同一槽），不进任务结构、零新指令、ABI 只加法。多返回值 = 多个 `out`（状态返回 + 结果出参），不引入元组返回。出参类型可以是多层指针（`out Node*` 指向调用方 `Node*` 变量，`out int**`/`ref int**` 直接操作调用方 `int**` 变量，`**pp` 也可作 `ref int` 实参）；只要类型逐层一致且是可赋值左值。

实现管道：

- 解析（`parse/ParserCore.cpp` + `ParserDecl.cpp`）：`Parser::takeParamModifier` 在参数位前瞻识别 `out`/`ref`——只认「修饰词 + 类型 + 参数名」形态（类型关键字、集合/span、限定名、`名字*`、`名字 名字`），叫 out/ref 的类型名、变量名、`obr::print::out` 都不受牵连；修饰词存 `Param.mode`（`Ast.hpp` 的 `ParamMode`）。
- 签名与 mangling（`type/Type.cpp` 的 `typeText`、`Sema.cpp` 的 `paramSignature`、`codegen/Generate.cpp` 的 `paramSymbol`）：修饰词与指针指向/层数都进类型文本（`out long` / `ref long` / `long` 三形不同文；`long*` 与 `long**`/`long***` 也按星号层数区分，一层输出与旧版一致）。**并修既有碰撞面**：`long*` 与 `string*` 不再同符号（过去都渲染「指针」），`Pair` 与 `Pair*` 也分开——pointee 进 `typeText` 是消除隐患不是改语义。接口签名比对两份实现同轮改（`Checker::sameMethodSignature`、`Checker::sameOverrideSignature` 与 `Generator::findMethodIndex` 都加修饰词与层数比较）。**mangling 变更需全库重编**：同名导出/导入多于一份时的 `__` 参数符号会变（`long*`/`string*` 形参的 `.zdll` 符号名与旧编译产物不再对齐）；符号是编译器私有命名，M-J 才升承诺。一层 `T*` 的类型文本与旧版逐字节一致，多层只在类型文本/mangle 末尾追加星号。
- 语义（`sema/`）：`fits` / `identicalArg` / `pickOverload` 区分 out/ref/无修饰——out/ref 实参必须是可赋值左值（变量/字段/下标/`*指针`，`assignableLValue` 与赋值目标同形）且类型逐位一致（写回通道不加宽；裸指针按 pointee 区分）；`f(out long)`、`f(ref long)`、`f(long)` 是三个函数，同一左值两形对倒按多义拒绝。out 形参名的只写检查是 `checkOutUse` 收尾遍历（`CheckerStmt.cpp`）：写位链（`x = v`、`x.字段 = v`）、`&x`、out/ref 实参位转发放行，取值位拒绝「out 形参只能写，不能读」。out/ref 形参函数禁止内联（`Inline.cpp` zap 护栏，同结构体展平 ABI）；`@Fails` + out 的失败路径不写出参（失败发射本就不写，文档口径 = 值保持调用前、调用方不得依赖）。
- 降级（`codegen/`）：out/ref 形参在被调方序言就是一个普通地址字槽（`LowerStmt.cpp` 展平 1 字，复用 `Function.retSlot` 隐藏字参数先例）；实参位置发射走 `emitArgAddress`（`LowerUtil.cpp`：变量槽地址、`emitAddress` 左值链、集合/span 元素地址），被调方读写走 `emitIndirectLoad` / `emitIndirectStore`（与 `*p = v` 同一指令形状），`&x` 对 out/ref 形参给出槽里的地址字；调用点按形参修饰分流（`LowerExpr.cpp` 的 genCall/genCallStruct/genNew、`LowerCall.cpp` 的接口/覆盖派发）。上限沿既有约束：普通调用 out 参数与参数共用参数字上限，itable 派发方法含 out 总字数 ≤5。
- `out span[byte]` 已启用（M-B 决定 3 的出参形态）：一个地址字指向调用方两字切片，被调方整值写回；`ref span[byte]` 还可按元素读写。

**窗口槽登记表**（M-C 决定 5）：svc 窗口 = 本核界限起点 `home`；+128..+320 是 per-service 的描述符与个数槽。**新增服务必须登记**；现存约定（`obr::proc::open` 的 fd@+192 等）不动、如实记录。服务号与内核入口一致，返回值就是内核状态（0 = 成功）。

| 服务 | 名字 | 入参槽 | 出参槽 |
| --- | --- | --- | --- |
| 2 | alloc | +0 位数 | 返回值即块地址 |
| 3 | free | +0 块地址、+64 位数 | — |
| 4 | stat | 路径 +16384 | +128 种类、+192 大小、+256 权限、+320 属主；+384 属组、+448 访问时间、+576 修改时间、+640 状态时间 |
| 5 | open | +128 标志、路径 +16384 | +192 描述符 |
| 6 | close | +128 描述符 | — |
| 7 | read | +128 描述符、+192 偏移、+256 个数 | +320 实际个数（字节 +131072） |
| 8 | write | +128 描述符、+192 偏移、+256 个数 | +320 实际个数（字节 +131072） |
| 9 | readdir | +128 下标、+192 容量、路径 +16384 | +256 名字个数（名字 +131072） |
| 10 | mkdir | 路径 +16384 | — |
| 11 | unlink | 路径 +16384 | — |
| 12 | load | +0 核心号 | 返回值即装上的核心 |
| 13 | unload | +0 核心号 | — |
| 14 | chmod | +128 权限、路径 +16384 | — |
| 15 | chown | +128 属主、+192 属组、路径 +16384 | — |
| 16 | chdir | 路径 +16384 | — |
| 17 | spawn | +128 核心 | +192 pid、+256 实际核心 |
| 18 | kill | +128 pid、+192 信号号 | — |
| 19 | sigtake | — | — |
| 20 | pipe | — | +128 读端、+192 写端 |
| 21 | wait | +128 pid | +192 退出码 |
| 22 | loadlib | 路径 +16384 | +192 入口地址 |
| 23 | devio | +128 方向、+256 个数 | +320 实际个数（字节 +131072） |
| 24 | dup | +128 旧描述符 | +192 新描述符 |
| 25 | dup2 | +128 旧描述符、+192 目标描述符 | — |
| 26 | font | +128 下标 | +128 引导时在不在、+192 八位组数、+512 路径 |
| 28 | exit | +128 退出码 | — |
| 29 | getcwd | — | +256 路径长度（路径 +131072） |
| 30 | clock | — | +128 毫秒 |
| 31 | utime | +128 setAccess、+192 setModify、+256 access、+320 modify、路径 +16384 | — |
| 32 | ident | — | +128 uid、+192 gid、+256 euid、+320 egid |
| 33 | task | +128 起始下标 | +192 本下标、+320 下一下标 |
| 34 | list | +128 起始下标、+192 容量 | +256 条数、+320 八位组数（记录 +131072） |
| 35 | prompt | — | — |
| 36 | command | — | — |
| 37 | frame | — | — |
| 38 | frameWait | — | — |
| 39 | present | — | — |
| 40 | feed | — | — |
| 41 | nicProbe | — | 网卡探测状态 |
| 42 | nicSend | 正文 +131072 | 发送状态 |
| 43 | nicReceive | — | 字节数，正文 +131072 |
| 44 | nicSelfCheck | — | 自检状态 |
| 45 | nicConfigure | — | 配置状态 |
| 46 | spawnFlat | 路径 +16384、+448 上限、+576 核、+1024 位图 | +192 pid、+256 实际核 |
| 47 | spawnMany | +960 上限、+1024 核位图 | 创建数；+384 峰值、+640 起每核创建数 |
| 48 | flatDone | +64 操作（1 清零、2 加一、0 读） | 窗口任务完成计数 |
| 49 | monotonic | — | 单调时钟毫秒 |
| 50 | clockSet | +128 Unix 毫秒 | — |
| 51 | flatDoneReset | — | 清零服务 48 与每核计数 |
| 52 | idleMask | — | 核 3–7 可装入位图 |
| 53 | coreState | +448 核号 | state/why/held/running |
| 54 | parkCore | +448 核号 | 0 成功、2 无任务、7 无槽 |
| 55 | restartDriver | +128 旧 pid、+16384 新路径 | +192 pid、+256 实际核 |
| 56 | drvManage | +64 操作、+128 pid、+16384 路径 | +2048 升级 SIGKILL 位 |
| 57 | handover | +64 操作、+128 长度、正文 +131072 | — |
| 58 | inputRead | — | 字节数，正文 +131072 |
| 59 | kbdState | +64 操作、+131072 四字 | 状态 32 |
| 60 | inputHead | — | 键盘镜像环累计字节数 |
| 61 | pointerPoll | — | 1/0，正文 +131072 |
| 62 | mouseState | +64 操作、+131072 四字 | 状态 32 |
| 63 | pointerPage | — | 正文 +131072 |
| 64 | pointerCount | — | 指针环累计事件数 |
| 65 | myHome | — | 调用者窗口/数据起点 |
| 66/67/68 | diag | — | 最近 pid / home / kSp |
| 69 | gpuState | — | 16，正文 +131072 |
| 70 | gpuPublish | +131072/+131136 frames/base | — |
| 71 | gpuPacked | — | frames 与 base 组合标量 |
| 72 | kbdPacked | — | events 与 base 组合标量 |
| 73 | gridInfo | — | +128 列、+192 行、+256 光标行、+320 光标列 |
| 74 | gridRead | +128 起始行、+192 起始列、+256 格数、+320 目的地址 | +384 实际格数；每格两字（标量、属性） |
| 75 | gridWrite | +128 起始行、+192 起始列、+256 格数、+320 源地址 | +384 实际格数；每格两字（标量、属性） |
| 76 | gridCursor | +128 操作（0 读、1 设）、+192 行、+256 列 | 读时 +192 行、+256 列 |
| 77 | gridScroll | +128 操作（0 上滚、1 下滚、2 清屏）、+192 行数（0/缺省=1） | — |
| 80 | bindWho | — | core 3 上旧布局绑定任务 pid |
| 81 | faultWho | — | core 3 上 fault 任务 pid |
| 83 | mousePacked | — | events 与 base 组合标量 |
| 84 | atomicCas | +128 地址、+192 期望、+256 新值 | 回复 0 成功/13 地址非法；+320 旧值 |
| 85 | atomicFetchAdd | +128 地址、+192 增量 | 回复 0 成功/13 地址非法；+320 旧值 |
| 86 | fence | — | 回复 0（svc 边界即 publishDirty + forget-reads） |
| 91 | conline | — | +320 个数（正文 +131072，不含换行）。0 成功，8 没有更多输入，11 已有等待者；行未齐则不返回 |

`obr.proc.proc` 提供 73–77 的包装：`gridInfo`、`gridRead`、`gridWrite`、`gridCursor`、`gridScroll`。`ZerOS-PRO/Resource/Bin/lib/screen` 在这层上提供属性字、格子缓冲、字符串/十进制写入和清屏/光标辅助，`vi` 与 `top` 共用。`obr::proc::conline` 是服务 91。

窗口里不属 +128..+320 的既有约定：+0 / +64 归分配释放装入卸下（服务 2/3/12/13），+384 / +448 / +576 / +640 归 stat 与 task 的属组与时间戳，+512 只给服务 26 回写字体路径，+12288 附近是调用帧，+16384 请求路径（计数字符串），+131072 读写与目录项八位组区（相邻隔 8 位）。+384 及以后归新服务顺序分配，编译器不管理、文档管理；N-3 的服务 74/75 用 +384 回实际读写格数，41–86 与 91 的槽用途已在上表登记，新增服务仍必须登记。

`import obr.term.in;` 读 `lib/obr/term/in.mr`，函数体在 `lib/obr/term/in.obr`，和程序一起交给编译器，不进内核。`obr::in::line()` 不收路径，调用方不传 home，也不写换行字节。它经服务 91 读控制台下一行：行已经在队列里就马上返回，否则等到这一行交出来。成功得到的字符串不含换行。没有更多输入是 `Status::End`，`try` 能接住。这一片不是整库升级。

`import obr.proc.id;` 读 `lib/obr/proc/id.mr`，函数体在 `lib/obr/proc/id.obr`，和程序一起交给编译器，不进内核。`obr::id::uid()`、`euid()`、`gid()` 不收参数。调用方不传 home，也不 `import obr.sys`、`obr.sys.os` 或 `memory`。它们经已经有的系统调用 53、54、55 读出调用者的用户号、有效用户号和组号，返回值是 `long`，和进程凭证是同一组数。home 只留在库实现里。这一片不是整库升级，也不改用户号。

`import obr.text.words;` 读 `lib/obr/text/words.mr`，函数体在 `lib/obr/text/words.obr`，和程序一起交给编译器，不进内核。`obr::words::split(string)` 按空白把一行拆成 `array[string]`。空格、制表、换行和回车是分隔，连续的算一个，开头和结尾丢掉。下标 0 是第一个词，后面是后续参数。空行，或只有这些空白，得到长度为 0 的数组。引号、管道和后台符号没有特殊语法，原样留在词里。调用方不传 home，也不 `import obr.sys`、`obr.sys.os` 或 `memory`。空白用标量相等判断，词用 `sub` 取出，遍历用 `for-in`。不新增指令。正例是 `examples/words-split.obr`：`hello world` 是 `hello` 和 `world`，空行长度是 0。`obr::words::quote(string)` 也返回 `array[string]`，并且是 `@Fails`。双引号成对时，引号里面的空格、制表、换行和回车留在同一个词里，引号本身不留在结果里。引号外面仍按空白切开，连续空白算一个分隔，两头空白丢掉。引号外面没有空白时，引号两边的文本是同一个词。一对空引号是一个空词。引号没有配上对是 `Status::Unclosed`，`try` 能接住。竖线、`&`、单引号和反斜杠这一片仍不做语法，原样留在词里。正例是 `examples/words-quote.obr`：`echo "hello world"` 是 `echo` 和 `hello world`。没有配上的引号被 `try` 接住。`split` 的签名和行为不变。`obr::words::squote(string)` 也返回 `array[string]`，并且是 `@Fails`。单引号成对时，引号里面的空格、制表、换行和回车留在同一个词里，引号本身不留在结果里。只认键盘上的单引号。引号外面仍按空白切开，连续空白算一个分隔，两头空白丢掉。引号外面没有空白时，引号两边的文本是同一个词。一对空引号是一个空词。单引号没有配上对也是 `Status::Unclosed`，`try` 能接住。双引号、竖线、`&` 和反斜杠这一片仍不做语法，原样留在词里。正例是 `examples/words-squote.obr`：`echo 'hello world'` 是 `echo` 和 `hello world`。没有配上的单引号被 `try` 接住。`quote` 的签名和行为不变。`obr::words::quotes(string)` 也返回 `array[string]`，并且是 `@Fails`。同一行里，成对的单引号和成对的双引号都把里面的空白留在同一个词里，引号本身不留在结果里。正在用的那一种配上对之前，另一种引号是内容，留在词里。引号外面仍按空白切开，连续空白算一个分隔，两头空白丢掉。引号外面没有空白时，引号两边的文本是同一个词。一对空引号是一个空词。任何一种引号没有配上对都是 `Status::Unclosed`，`try` 能接住。竖线、`&` 和反斜杠这一片仍不做语法，原样留在词里。正例是 `examples/words-quotes.obr`：`echo 'say "hi there"'` 是 `echo` 和 `say "hi there"`，`echo "say 'hi there'"` 是 `echo` 和 `say 'hi there'`。没有配上的单引号或双引号被 `try` 接住。`split`、`quote`、`squote` 的签名和行为不变。这一片不是整库升级，也不重写 shell。

`import obr.fs.file;` 读 `lib/obr/fs/file.mr`，函数体在 `lib/obr/fs/file.obr`，和程序一起交给编译器，不进内核。`obr::file::append(string path, string text)` 把一段字符串接到文件末尾。原来的正文还在。没有这个路径时建一个文件。路径是目录是 `Status::NotFile`，父目录没有是 `Status::NotDirectory`，`try` 能接住。调用方不传 home，也不 `import obr.sys`、`obr.sys.os` 或 `memory`。库里用已有的成块读写；放得进一窗的新文字只搬一次。不新增指令。`read`、`write`、`copy`、`line` 的签名不变，`write` 仍是整段换掉。正例是 `examples/file-append.obr`：文件里已有 `hello`，追加 `!` 之后读回 `hello!`。这一片不是整库升级。

## 函数指针 fn(...)（M-F）

`fn(long, long): long`、`deRfun apply(fn(long, long): long f, long a, long b): long`、`@Fails fn(long): long`：
`fn` 是关键字，`fn(参数表): 返回` 是函数指针类型（`@Fails` 前缀是可失败形）。值 = **裸 64 位代码地址**：
ZAP/链接映像里是函数标签的指令编号，原生映像里是位地址；没有对象头、没有闭包上下文、不分配。
`&函数名` 取地址（对「& 只能取变量地址」开函数名例外），`fptr(实参)` 间接调用；
`table[i](实参)`、`obj.cb(实参)`、`(*p)(实参)` 也收成间接调用。函数指针可作参数、返回值、字段、数组元素。
需要 `#VERSION 2`。

实现管道：

- 词法/语法（`token/Token.hpp`、`Lexer.cpp`、`parse/ParserType.cpp` 的 `parseFn`）：`fn` 进关键字表；
  类型文本是规范形（`fn(参数,参数):返回`，参数可带 `out `/`ref ` 前缀，返回可以是嵌套 `fn`）。
  `Parser::describe`/`scanTypeAt`/`takeParamModifier` 同步识别 fn 类型；`parsePost` 把
  `被调值(实参)` 收成 Call + 负标记 -30（kids[0] 是被调值）；`genericCallAhead` 只在方括号里
  真的扫描成类型时才认泛型调用，`table[0](...)` 不会被误认成泛型。
- 签名文本与比较（`type/Type.cpp` 的 `fnTypeText/fnTypeParts/fnSameSignature/fnFailsCompatible`）：
  `TypeKind::Fn` 的 `typeName` 就是签名文本；参数序列、返回类型、失败性、修饰词参与赋值/实参/
  重载/接口比对与 mangling（`typeText` 原样输出文本）。ZCP3 签名接受标量、指针/类/接口/
  `string`、枚举、集合引用、嵌套 fn，以及按值 struct、`@Packed struct`、union、span 参数与聚合返回；
  聚合名和 span 元素类型逐字匹配，legacy 后端仍拒绝这些聚合 fn 签名。
- 语义（`sema/CheckerFn.cpp`）：`&函数名` 在可见集里找唯一同名函数（同名重载取址拒绝），
  导入函数与指令函数拒绝；标 `Function::addressed` 防内联并强制输出函数体。`@Callfun` 与
  private 的边界同直接调用（取地址等于拿到调用能力）。
  可失败 fn 可以指向不可失败函数，反之编译失败「可失败 fn 不能赋给不可失败 fn（失败性不能收窄）」。
  绑定方法 `&对象.方法` 产生新闭包类型 `closure(...)`（捕获对象引用），不再是旧 `fn`；旧 `fn` 仍不支持绑定方法。跨映像：导入/导出函数的签名面出现 fn 或 closure、
  动态库与 PIE 使用 fn 或 closure，都编译拒绝（值只在各自映像内部一致）。
- 降级（`codegen/LowerFn.cpp`）：`&f` 发 `fnaddr r0, 函数标签`；间接调用把被调值先落临时槽，
  调用点先判空（空 → 合成 `fail.of` code 4 进 r1），参数按普通调用 ABI 种到 r1..r6/软件栈，
  目标地址用 r7 做地址暂存在参数种完后装进 r0（r4/r5 已装第 4、5 个参数，不能碰），再发
  `fncall r0, 返回标号`。失败性加宽的运行时契约：**取过地址的不可失败函数在每条返回前把 r1 归零**
  （`currentAddressed_`），所以任何拷贝路径上的 `fn` → `@Fails fn` 都安全，失败通道不会读到垃圾。
- 映像（`image/NativeImage.cpp`、`image/Write.cpp`）：原生映像新增两条伪指令——`fnaddr rD, 步号`
  （`mov rD, (12 + 代码偏移) × 8` 的位地址）与 `fncall rN`（`FF /2`，复用 `itable.call` 尾部的
  `call rax` 形态，不加 CPU 指令）。链接/PIE 与旧映像把 `fncall rN, 标号` 展开成
  `place r7, 标号` + `jmp rN`（ZCP1 只有寄存器间接跳转，r7 是链接寄存器）；一行展开两条指令，
  对照表逐条对齐、步号与重定位按两行算。`fnaddr` 与 `place` 同编码，写 `.zap` 文本时保留助记符。
- 空判定在调用点，不是表项约定：interface 表项的 `-1` → halt stub 不适用于 fn。空调用产生的
  失败值走既有 `try`/`@Fails`/未接住终止 `rax = -code` 链（code 4），不另设停机。

与 interface 的分工：静态表、比较器、裸回调（没有对象身份）用 fn，零对象开销；有对象身份的多态
用 interface/itable。需要上下文的回调或绑定方法用新类型 `closure(...)`；旧 `fn(...)` 的语法和单字裸代码地址 ABI 完全不变。

## 闭包 closure / lambda / 绑定方法（方向 A）

```text
var[closure(long, long): long] add = lambda(long x, long y): long { return x + y; };
@Fails closure(long): long risky = @Fails lambda(long x): long { throw fail.of(1L); };
closure(long): long bound = &counter.add;
```

- **类型与版本**：`closure(参数表): 返回` 是两字值类型（`closure` 进关键字表），返回可写 `void`，可带 `@Fails`；参数可带 `out`/`ref`，可嵌套闭包。需要 `#VERSION 2`，且只在 ZCP3/ZBIN 后端支持；`--legacy` 对闭包类型、`lambda` 和绑定方法都报带文件:行号的「只在 ZCP3/ZBIN 后端支持」，不静默错误。旧 `fn(...)` 继续是单字裸代码地址 ABI，`fn` 与 `closure` 不互转。
- **表示与调用 ABI**：`sizeof(closure(...))` = 128 位、`alignof` = 64 位；值块 16 字节：字 0 = 代码入口（合成函数符号地址，ZCP3 `address` 重定位），字 1 = 堆上环境指针。按值赋值/传参/返回/结构体字段/`array`/`list` 元素/`map` 值都按两字拷贝；调用时环境指针作为隐藏第一字参数（参数区 `r1` 之后），聚合返回仍把隐藏目的槽放最前，调用后用 `entry != 0` 判空，空闭包（未初始化或 `null`）产生失败值 `code = 4` 走既有 `try`/`@Fails`/未接住链。`@Fails closure` 可接收不可失败 lambda（加宽），反向编译拒绝「可失败 fn 不能赋给不可失败 fn（失败性不能收窄）」。
- **捕获语义**：lambda 隐式按值捕获函数体（含嵌套 lambda 体）引用到的外层局部变量、形参和 `this`（类方法里未限定字段按 `this` 捕获），在创建点求值并复制到 `__zcp3_alloc` 堆环境（无 GC，只增长）；之后外层改写不影响闭包。每次调用把环境里的捕获读进本帧槽，调用内修改只在该次调用内可见，不回写外层变量也不持久化到下次调用；捕获对象/字符串/集合/`fn`/嵌套闭包复制引用本身，捕获结构体/union/`span`/闭包按值复制。不能捕获 `out` 形参；跨帧逃逸的裸指针生命周期由用户负责。
- **绑定方法**：`&对象.方法` 生成 `closure(方法显式参数): 返回`（保留方法失败性），环境保存对象引用；调用经类静态/虚派发或接口派发，修改对象字段回写原对象。方法名在同类型/类链重载多于一个时拒绝；找不到报「没有方法」。类/接口方法可带闭包参数和返回。
- **位置与限制**：闭包可作局部变量、形参、返回值、结构体字段、`array`/`list` 元素、`map` 值；不能作类字段（类字段一字槽）、`static` 局部、三元结果、集合键、`packed`/`union` 成员；只能和 `null` 比较（`== null`/`!= null`，闭包之间比较拒绝），不能用 `!`。泛型实例会展平并替换闭包签名与 lambda 体；lambda 体不能写 `await`（「await 只能写在 async 函数里」），async 函数可 `await` 闭包调用。跨映像（导出/导入签名、动态库/PIE、`.zdll` 边界）拒绝闭包值。
- **实现**：`CheckerClosure.cpp` 在 Sema 检查点把 lambda 捕获后合成 `__obr_closure_N` 函数（隐藏环境参 + 捕获帧槽，`Function::isClosure`），`Zcp3Expr.cpp` 的 `compileLambda`/`compileClosureCall` 建堆环境、发入口符号地址并以两字 ABI 调用；调试侧车保留合成函数名与源文件行号。回归 `tests/closures.obr`、`Toolchain/obr-closure.test.mjs`。

## packed 结构体与 union（M-G）

```text
@Packed struct NasFrame {
  byte kind; byte flags; short length; int sequence; long offset;
}
union Bits { long whole; int low; short half; byte first; }
```

`@Packed` 是写在 `struct` 声明前的注解（沿 `@Overwrite` 先例，不新增关键字）；`union` 进关键字表，
`union 名字 { 成员; }` 与 `struct` 同层。两套布局都沿用 M-A 的单位与常量管道，ABI 只加法：
未标注 `struct` 的布局完全不变。

- **布局**：packed 字段按值自然宽度连续摆放、无填充：byte 8、short 16、int/char 32、
  long/float/double/指针 64 位（宽度即 alignof）。字段偏移是位偏移且必须 8 位对齐（八位组粒度）；
  字段宽度都是 8 的倍数，合法声明一定对齐。字段只能是标量、指针、枚举或另一个 packed 结构体；
  普通结构体（槽密度）没有单一段的字节宽度，嵌进 packed 时编译拒绝（`bad-packed-align.obr`）。
  `sizeof(@Packed 结构)` = 各字段宽度和上取整到 8 位；`alignof` = 8；`offsetof` 同 M-A 单位（位）。
  值占 `ceil(bits/64)` 个 64 位字，整值拷贝只搬 `ceil(bits/8)` 个八位组（`emitPackedCopyFrom`），
  不把块尾填充盖到相邻字节上。packed 结构体不能用常量聚合字面量；集合元素可以放（装箱副本按字节块拷贝）。
- **union**：成员全在偏移 0，裸重解释、无 tag（判别式 union 用既有 class+enum 组合表达，不入语言）；
  `sizeof(union)` = 成员 sizeof 最大值（标量/指针按 64 位槽，packed 结构体按 bits），值占
  `ceil(sizeof/64)` 个 64 位字，整值赋值只允许同一 union。成员只能是无析构的值类型：
  标量、指针、枚举、packed 结构体；带 `@Destruct` 的类引用入 union 编译拒绝（`bad-union-dtor.obr`），
  普通结构体、span、string、集合、接口也不能作成员。union 与 packed 结构体都不能比较、不能作三元结果。
  union 不能放进集合/类字段/结构体字段；packed 结构体同结构体：不能作类字段，可以作普通结构体的字段与集合元素。legacy 后端的接口方法不能按值收/返回 union 或 packed 结构体，函数指针签名也不能按值收/返回它们；ZCP3 接口方法与函数指针支持这两类聚合值，`Iterable.next()` 也可返回它们供 `for-in` 遍历。
- **两种密度**：结构体/类是槽密度（字段隔 64 位）；packed/八位组区是字节密度（隔 8 位）。
  packed 字段访问自动走字节密度：`Address + 位偏移` 后发 `ldi.octet/16/32/64`（写用 `sti.*`），
  宽度取自成员值宽；`Member` 节点带 `packedAccess` + `fieldWidth`（`sema/CheckerExpr.cpp` 设置），
  `codegen/LowerExpr.cpp` 的成员读/写按它分流。`memory::*` 与 `(T*)地址` 强转是两密度之间的桥：
  取 packed 字段用字段访问，取原始八位组用 `memory::loadOctet/storeOctet`。
- **端序原语**：`lib/obr/sys/oct.mr` / `lib/obr/sys/oct.obr` 的 `obr::oct` 新增
  `le16/le32/le64`、`be16/be32/be64`：单参 = get（八位组序列 → 值），双参 = put（值 → 八位组序列），
  地址是位地址、相邻八位组隔 8 位。实现用乘除不用移位（避开「移位收成 32 位」的现行限制，
  存量端序代码本就如此）；负数按二进制补码（`floorDiv256` 做算术右移 8 位的等价，取八位组用
  `value - floorDiv256(value) * 256`）。packed 字段访问与这组 put/get 是同一字节密度口径。
- 解析：`parse/ParserDecl.cpp` 的 `parseTop` 收 `@Packed`（只允许紧接 `struct`）与 `parseUnion`；
  `Ast.hpp` 的 `StructDecl.packed/bits`、`UnionDecl`、`Field.width`、`Expr.packedAccess/fieldWidth`；
  Sema 的 `layoutStructs` 分支 + `layoutUnions`（`sema/CheckerType.cpp`）算宽与偏移，
  `layoutSpan/layoutAlign/layoutFieldOffset`（`sema/CheckerConst.cpp`）给 sizeof/alignof/offsetof 的答案。

## defer / assert / panic（M-H）

```text
defer close(fd);                 // 调用或赋值都行
assert n > 0;                    // 失败 = panic
assert n == 4, "n 应该是 4";     // 带消息；括号形 assert (n == 4, "…"); 同义
panic("配置缺失");               // 不可恢复停机：消息 + file:line 写 fd 2 后 halt，rax = -1
```

`defer` / `assert` / `panic` 进关键字表（同 `fn`、`union` 先例，用户函数/变量不得同名）。
三者都是语句，不进表达式管道。

- **defer 降级为合成析构记录**：执行到 `defer 表达式;` 时压一条影子记录
  `{外层帧基址, 清扫桩标签, 前一条}`（与 `@Destruct` 所有权对象同一链根 `kDtorRootCell`），
  并把该语句的 armed 标志置 1。四个出口共用、同一 LIFO 序（后注册先执行）：
  作用域退出（`emitFrameEndDtors`）、`return`（`emitAllFrameDtors`）、失败传播
  （`emitFailureSite` → `emitDtorsThrough`）、放弃清扫（`__dtor_sweep`）。
  defer 与对象析构按**注册顺序**自然交错，不另设优先级。作用域进退靠 `dtorFrames_`
  （编译期栈），记录链只承担运行时的放弃清扫。
- **循环体是每轮的作用域**；`break` / `continue` 走 `emitDtorsAbove`，目标帧以上的 defer
  照跑。`switch` 分支与 `continue` 可能跳过 defer 语句本身：armed 标志在函数入口清零
  （`armDeferFlags`）、登记时置 1、出口测试并清零——没走到的那一轮不补跑。
- 表达式只能是调用（Call/VirtualCall/Dispatch）或赋值；`?` 与任何可失败操作在 Sema 拒绝
  （失败值在放弃清扫路径没有归宿）。带 defer 的函数禁 `goto`（沿 dtorFrame 禁令）且
  禁止内联（`prepareInline` 的 `deferFrame` 护栏）——清扫桩按外层帧布局重放表达式。
- **清扫桩**：每条 defer 一个 `df<N>` 例程，记录第一字是登记它的那一帧基址。桩不建自己的帧：
  把 `kFrame` / `kSp` 切到外层帧、保存链接寄存器（`kDeferLinkCell`），执行完按保存的 r7 返回。
  `emitDtorSweepRoutines` 在对象析构比较链之后按同一形态比较 defer 桩标签并 `call`；
  清扫例程额外保存/还原调用方 `kSp`（`kDtorSpCell`）。没有 defer 的映像不发这些指令，
  存量字节不变。
- **析构入口快照**：`emitFrameEndDtors` / `emitAllFrameDtors` / `emitDtorsAbove` /
  `emitDtorsThrough` 迭代前拷贝 entries——defer 表达式可能内联展开，展开会往 `dtorFrames_`
  压新帧并使引用失效（M2 的析构调用不会触发，因为析构函数禁内联）。
- **assert**：条件为假 → 同一 `__panic`；诊断带 `文件名:行号`（文件名取交付路径的最后一段）。
  assert 不剔除（恒真也发运行时检查）；纯字面量常量假在 Sema 报错（`constantTruthOf`）。
  第二参必须是字符串字面量。消息与 file:line 在 Sema 拼好、按 UTF-8 八位组收进单元静态串表
  （`unit.strings`，一个八位组一个标量），运行时不读 `.debug`。
- **panic**：`__panic` 是唯一收尾例程，两条退出口径：
  **guest**（`-pie` 映像——build-guest 给每个用户程序（含 `/bin`）的标记）：服务 65 取窗口起点，
  字节区 `home+131072` 逐八位组写消息（`+128` 描述符 2、`+192` 偏移 0、`+256` 个数），
  服务 8 写一次；再填 `+128 = 255`，服务 28 交出退出码（255 = -1 的八位组口径；核上的普通
  halt 被 `schedSweep` 固定成 `procExit(core, 0)`，靠 halt 表达不了非 0 退出）。
  **裸映像/纯 CPU 仿真**（没有内核；内核自身 `-slot 2` 也归这一类——它自己就是服务分发，
  不能发 svc）：只 halt，`rax = -1`。home 为 0 或服务 28 未被收走时落回同一条 halt 兜底。
  panic 不返回，defer 与析构都不跑（不可恢复的定义）。
  失败值仍在 r1 通道（`rax = -code`），两者不同界：可恢复 = 失败值，不可恢复 = panic/halt。

## volatile 与原子访问（M-D/M-E）

`volatile T*` 是指向 volatile 的指针（点类型只接受单字标量），经 `*p` 的每次读写都是 volatile 访问。
多层 `volatile T**`/`volatile T***` 采用链式 volatile：沿解引用链的每一层（含中间指针槽和最终 `T`）
读写都按 volatile 面发射（保守，不静默丢 volatile）；`volatile` 与普通指针（含多层）隐式互转仍拒绝。
Ast 类型记录（Expr/Stmt/Param/Field/ConstDecl/Function.ret 等）带 `ptrDepth` 与 `volatilePointee` 位；
`parseType` 收 `volatile T*`/`volatile T**`（`volatileQualifier` 前瞻识别，叫 volatile 的类型/变量仍可用）；
转换规则：volatile↔普通指针隐式互转拒绝（赋值/初值/实参/返回），同点同层类型显式转换（`(volatile long*)p`、
`(volatile long**)vpp`、`(long*)vp`）才放行，涉及 volatile 的转换只在同点同层类型之间放行（无关指针互转拒绝）。

**Peephole volatile 规则**：volatile 访问以 `vld.` / `vst.` 未登记助记符面发射（`image/Write.cpp` 与
`image/NativeImage.cpp` 里是 `ldi.` / `sti.` 的同编码别名，不是新指令）。四个危险优化对 volatile 全关：
重复 load 合并（`takeLoad`/`holds`）、常量匹配删读（`holds` 常量条件）、store→load 转发（`rememberStore`）、
常量指针折叠（`Fold::knownAddr_`，volatile 指针不进 `remember`、`constantPtr` 拒绝 volatile）。
`vld.`/`vst.` 在 `liveOf` 按未知助记符 `Keep+Clobber`、`forward` 里 `clearAll`——多条 volatile 访问逐条保留，
内联展开不跨 volatile 合并。**没有重排器**：`forward()` 只删或原位替换、从不交换顺序，「不可重排」今天已成立；
将来若加重排器，volatile 面是硬约束。`peel()` 维持关闭（M-D 规则落地是它重启的前提，重启见余量清单）。

**atomic/fence 编译期管道**：`lib/obr/sys/atomic.mr` 声明 `obr::atomic::load/store/cas/fetchAdd` 与
`memory::fence()`，外加 `obr::atomic::MemoryOrder` 枚举（Acquire/Release/SeqCst，没有 relaxed）。
`load` / `store` 的函数体在 `lib/obr/sys/atomic.obr`（同目录清单在完整编译时并进链接），客程序能写出同一份：
`return *p` 与 `*p = value`。调用处按这份函数体展开成 `vld.64` / `vst.64`，不求值内存序，
序不进指令。三种序发出的访存相同，不另发栅栏。
`cas` / `fetchAdd` / `memory::fence` 仍是内建：一份函数体发不出 `-pie` 的 svc 和裸映像的 `dwell 0` 或停机。
签名面由 `intrinsic/Intrinsic.cpp` 的 `libraryFunction` 认证 `cas` / `fetchAdd` / `fence`
（地址参数必须是 `volatile long*`，cas/fetchAdd 返回旧值）；`sema/CheckerAtomic.cpp` 做编译期校验
（常量位址 64 位对齐、内存序必须写 MemoryOrder 常量）。内存序是编译期标注，不进运行时、不进入访存指令。

**atomic/fence 运行时**（本轮落地）：`atomic.cas/fetchAdd` 走监督核信箱服务 84/85——编译器先发
服务 65 取调用者窗口起点（flat 任务的窗口是 `task.mm.origin`，与 `query(1,8,core)` 的 bound 起点
可能不同，必须用与内核 `callerHome` 同源的那一个），把地址/期望/新值写 `+128/+192/+256`；内核
单线程分发把读改写串行化，旧值回写 `+320`，回复 0 成功、13 地址非法（负数、非 64 位对齐或越出
八核窗口；不访问内存，`+320` 写 0）。`memory::fence()`：guest 映像（`-pie`）发一次轻量 svc 86（ping，
回复 0），svc 边界由宿主执行 `publishDirty` + `forget-reads`（release+acquire 全屏障）；裸映像/
内核自身（无 `-pie`）没有监督核可发 svc，走宿主已有的逃逸边界 flush 路径（`dwell 0`，不等待），
不加 CPU 指令、不改 ZCP1。内核 `syscall.obr` 编的是裸映像，它调用的 `memory::fence()` 是 `dwell 0`，不能改成 svc。裸映像/动态库（没有 `-pie` 标记）的 `cas/fetchAdd` 仍编成不可恢复
停机（没有监督核信箱可发；内核单线程不需要它们）。[Obr Language Tools](../ObrLanguageTools/README.md)
从模块声明读取签名和注释，语义诊断交由 `obrc -c -S`。语言规则的一致性校验见 `Toolchain/lint-skill-consistency.mjs`。

**运行时余量清单**（本轮已落地内核 MMIO volatile 化、信箱服务 84/85、fence 服务 86；下列三项
仍留余量，语义与验收口径以本文件为准；完整冻结见本地规划 `Obr Language Upgrade 3`（不交付）：

| 余量 | 内容 | 落地前的行为 |
| --- | --- | --- |
| acquire/release 动作（单条 load/store） | atomic.load 丢本核读缓存、atomic.store 写后发布（固件缓存模型 keptOctets/dirtyOctets/readCache） | 只发 volatile 访存面；svc 边界与信箱调用自带 publishDirty + forget-reads，单条 load/store 不单独发缓存动作 |
| 窥孔重启 | `peel()` 默认开启，`tools/pristine/src` 快照做语义回归 | **维持关闭**。前置已就绪：volatile 规则、内核 MMIO volatile 迁移、信箱服务 84/85、fence 服务 86 都已落地；仍缺「97 例逐字节 + 内核引导到提示符 + 全量语料」这一轮真机回归，等主线程统一验收后再重启 |
| 运行时行为例 | atomic 真并发/cas 正确性/fence 顺序的 guest 行为例（需要内核与多核） | 正例 `volatile-poll` / `atomic-signature` / `fence-order` 只证编译期面（RUNTIME_READY/FENCE_READY 门收住需要内核的调用）；运行时行为例随真机批补 |

## obr.text.fmt / obr.sys.io（M-I）

`lib/obr/text/fmt.mr` / `lib/obr/text/fmt.obr` 是无状态纯函数库：函数体和程序一起交给编译器，不编 `.zdll`。`lib/obr/sys/io.mr` / `lib/obr/sys/io.obr` 是带缓冲/设备状态的流库：编成 `/lib/obr.sys.io.zdll`，调用方写 `#DYN`，函数体不链进程序。新模块选源码链接还是 `.zdll`，按 `Documents/Rules/lib-module-link.mdc`。已经公布的链接方式保持原样。`obr.sys.print` 仍是底层字节输出，`obr.sys.io` 的输出面建在它的 4096 八位组缓冲上；`obr.sys.oct` 的 `copy/zero/eq` 是 memcpy/memset/memcmp 的唯一落点，不另立 `obr.mem`。

### obr.text.fmt

```text
@Fails text(long value, long base, long width, long fill, long align): string
@Fails format(string spec, long value): string
@Fails pad(string text, long width, long fill, long align): string
@Fails hex(long value, long digits): string
@Fails dec(long value): string
@Fails bin(long value, long digits): string
```

`text` 把整数写成 `base` 进制（2..36，大于 9 的数位用小写字母）；`width` 是最小宽度（0..256），不足时用 `fill` 码点补齐，`align` 0 右对齐、1 左对齐。负数的减号算在宽度里；右对齐补零在减号之后（同 printf 的 `-0042`），空格填充在减号之前；最小的 64 位负数不取相反数。`format` 是简易格式串：文字原样抄，恰好一个 `%[0|-][宽度]d/i/x/X/o/b` 转换，`%%` 是百分号本身；不支持正号、精度和多个转换。`pad` 按码点补宽，已经够宽就不截断。`hex`/`dec`/`bin` 分别是 16/10/2 进制的便捷面（`hex`/`bin` 的 `digits` 是最小位数，补零）。

| code | 含义 |
| --- | --- |
| 1 | 进制不在 2..36 |
| 2 | 宽度不在 0..256 |
| 3 | 填充码点不在 0..255 |
| 4 | 简易格式串不合法（没有转换、多个转换、未知转换、超长） |
| 5 | 对齐不是 0（右）或 1（左） |

失败时返回值不写；调用方用 `try` / `?` / `@Fails` 接。字符串构造走 `obr::text::from`，fmt 不做 UTF-8 编解码、不碰文件、没有静态状态。

### obr.sys.io

```text
@Fails print(long home, string text): void
@Fails println(long home, string text): void
@Fails printBytes(long home, span[byte] buf): void
@Fails flush(long home): void

@Fails read(long home, long fd, long offset, span[byte] buf): long
@Fails write(long home, long fd, long offset, span[byte] buf): long
@Fails writeAll(long home, long fd, long offset, span[byte] buf): long
@Fails writeText(long home, long fd, long offset, string text): long

@Fails lineOpen(long home, long fd): long
lineClose(long home, long state): void
@Fails readLine(long home, long state, span[byte] line, out long used): long
lineEnd(span[byte] buf, long used): long
@Fails lineFirst(span[byte] buf, long used, out long consumed): span[byte]
```

`print`/`println`/`printBytes`/`flush` 追加到 `obr.sys.print` 的缓冲；`println` 在字符串后补一个换行。这些函数以及 `read`/`write`/`writeText`/`lineOpen` 每次调用都把描述符 0 和 1 换成非阻塞的 `/dev/con`（方式 6 = 读写加非阻塞位）。没有交互终端时调用也会返回：内核状态 14「暂无」收成 0 个八位组，`obr.sys.print` 的 drain 留下还没写走的缓冲并返回 0，不再睡在满环或空键盘上。打不开 `/dev/con` 时保持原来的描述符。`read`/`write` 走 `obr.proc.proc` 的窗口字节区（`home + 131072`，一次最多 262144 个八位组），`buf.count` 是容量，返回实际个数；`writeAll` 反复写到写完或没有进展，`writeText` 把字符串按 UTF-8 编进窗口字节区再写。`lineOpen` 用 `obr::proc::alloc` 分配一份行读状态，`lineClose` 释放；状态块 = +0 描述符、+64 文件偏移、+128 缓存起点、+192 缓存终点、+256 到末尾、+512 起 4096 个八位组的缓存，整块 33280 位。`readLine` 从缓存逐字节取到 `line`（容量 = `.count`），去掉行尾 `\n` 和紧邻的 `\r`；返回 0 是读到一行，1 是没有更多字节（`used` 是最后一段残行，无输入的非阻塞读走这条）；换行后的剩余字节留在状态块里给下一次。`lineEnd`/`lineFirst` 是纯切分函数，不碰设备；`lineFirst` 返回指向 `buf` 的 span，`consumed` 包括换行。

| code | 含义 |
| --- | --- |
| 1 | 输出失败（`obr.sys.print` 返回 1） |
| 2 | 行读状态分配失败 |
| 8 | 没有完整行（`lineFirst`） |
| 9 | 参数、UTF-8 编码或容量不对 |
| 10 | 行比调用方 `line` 能放的长（已消费的前缀不回退，行缓冲要按最长行给足） |
| 101..107 | 内核 read/write 状态（`100 + 状态`，不含 14；14 是非阻塞「暂无」，收成 0 个八位组） |

`obr.sys.io` 的 `.zdll` 是自包含的：构建时把 `obr.sys.print.obr`、`obr.proc.proc.obr`、`obr.sys.oct.obr`、`obr.text.text.obr` 的实现一起交给编译器，因此 `obr.sys.io.zdll` 的导出表也带这些模块的符号。**同一程序不要同时用 `obr.sys.print.zdll` 和 `obr.sys.io.zdll` 写同一个流**——两者各带一份 4096 八位组缓冲。构建命令（`build-guest.mjs` 已按此接入）：

```text
obrc lib/obr/sys/io.obr lib/obr/sys/print.obr lib/obr/proc/proc.obr lib/obr/sys/oct.obr lib/obr/text/text.obr \
     -shared -slot 0 -I ZerOS-PRO/Hardware/Memory -I ZerOS-PRO/Hardware/Motherboard -o <root>/lib/obr.sys.io
```

`import obr.text.fmt;` 是无状态源码库：`build-guest.mjs` 在 Bin 源码出现这条 import 时追加 `lib/obr/text/fmt.obr` 和 `lib/obr/text/text.obr`（同一公共源按路径去重，避免源码同时 import obr.text.text 时重复定义）。`import obr.sys.io;` 只读头文件，运行时由 `#DYN` 装 `/lib/obr.sys.io.zdll`，不把 `.obr` 并进程序。

### obr.sys.oct 的 mem* 面

`zero(span[byte] buf): long` / `zero(long addr, long count): long` 是 memset(0)，返回清零的八位组数；`eq(span[byte] a, span[byte] b): long` / `eq(long a, long b, long count): long` 是 memcmp 的完整化（相同 1、不同 0、长度不齐 0）。旧 `(address, count)` 形态全部转调 span 版。span 的 `get/put` 在头文件和实现里都标 `@Fails`（下标越界 code 1），调用方用 `try` / `?` 接；单地址 `get(long addr)`/`put(long addr, long index, long value)` 保留原实现与负数语义。`memory::copy/fill/eq` 是同一批 span 包装层，`memory::eq` 转调 `obr::oct::eq`。

**验证口径**：`examples/fmt-basic.obr`（宽度/填充/进制/负号补零/CJK 码点宽度/4 类失败值）、`fmt-spec.obr`（简易格式串与格式错误）、`oct-mem.obr`（span 与旧 `(address,count)` 的 copy/zero/eq、越界失败值）、`io-line.obr`/`io-readline.obr`（行切分与缓冲状态机）、`io-print-host.obr`（测试替身下的 print/println/printBytes/flush）、`io-print.obr`/`io-fd.obr`（链上库后在客机跑；无输入的 read 得到 0，print/flush 在环满时也不睡）。上述可原生运行的例子退 0；`io-print` / `io-fd` 在非阻塞设备面上退 0；`.zdll` 构建退 0。

## 指令对照表

`obrc -debug` 在程序二进制旁边再写一份对照表。二进制和没有 `-debug` 时逐字节相同，版本也不变。CPU 不读对照表。`-zap` 仍然只写助记符，不把对照写进 `.zap`。这不是 Obr 语法，也不是新的 CPU 指令。

文件名是二进制路径加上 `.debug`。`-o Bios` 得到 `Bios` 和 `Bios.debug`。`-o program.zap` 时二进制是 `program`，对照表是 `program.debug`。

对照表是 UTF-8 文本，每一行以 LF 结束。原来的映像第一行是 `obr-debug 1`。原生映像第一行是 `obr-debug 2`，第一列改成该条指令的起始位地址，按映像放在位地址 0 计算，含 12 个八位组的文件头。后面每条最终指令一行，四个字段用一个制表符分开：

```text
指令编号	源文件	行号	函数名
```

`obr-debug 1` 的第一列从 0 起，和 CPU 取指用的编号相同。`obr-debug 2` 的第一列是起始位地址，不是这个编号。标号不算指令。`call` 展开成 `link`，`ret` 展开成 `jmp`，各算一条；`fncall` 在链接映像里展开成 `place r7` + `jmp rN` 两条（原生映像是单条 `call rN`），对照表按最终指令逐条对齐。一行 `chars` 展开出的多条指令共用这一行的位置。源文件是交给 obrc 的路径。行号从 1 起。函数名是 `main` 或 `名字::方法`。展开进调用处的函数，指令仍记下那个函数自己的文件、行号和名字。`main` 外面的启动指令没有语句，行号是 0，源文件和函数名留空。函数入口的建帧和结尾补上的拆帧记下这个函数的文件和名字，行号用 `deRfun` 那一行。运行时例程同样没有源行。空字段留空，不要写成占位词。源文件和函数名里没有制表符，也没有换行。

## 还没有

`system.mr`、`std::rout`、宏。集合没有垃圾回收。`set` 没有下标（数组、列表和 `map` 有下标；`map` 下标支持读取与 `=` 赋值，不支持 `++`/`--` 或复合赋值）。语言没有 JSON 类型，也没有硬件随机数。泛型类型别名 `using A[T] = ...;` 还没有（解析期明确拒绝，留作后续）。`--legacy` 对 `ulong`/`usize` 的 `/`、`%`、`/=`、`%=`、`>>`、`>>>` 明确拒绝（旧 ZAP 能力限制，待后续补齐），不静默按有符号计算。
编译期包注册表、网络拉取、热重载还没有。本地版本求解与版本化导入已支持；`#DYN` 运行时动态库由装载路径从 `/lib/<模块>.zdll` attach，清单里的 `zdll` 在完整编译后留下相对路径，编译期仍不打开、不链进、不下载；`.obrmeta` 侧车只做编译/链接期 ABI/版本检查，运行时装载器尚未校验。
闭包/lambda/绑定方法已支持 `closure(...)` 两字值（ZCP3/ZBIN 后端）；旧 `fn(...)` 仍是裸代码地址。符号命名规则本身是稳定承诺（见「模块系统（M-J）」）。
atomic.load/store 是客程序能写的 volatile 解引用（`vld.64` / `vst.64`）。cas/fetchAdd 与 memory::fence 按有没有 `-pie` 在编译期选择（服务 84/85/86，裸映像分别是停机和 `dwell 0`）。单条 atomic.load/store 的缓存动作、窥孔重启与 atomic 真并发/fence 顺序的 guest 行为例仍是运行时余量（清单见「volatile 与原子访问」）。

一次编译多个源文件：

```text
obrc main.obr math.obr -o program.zap
```

`import math;` 会在这些 `.obr` 所在目录、`-I` 目录，以及编译器旁的 `lib/` 里找唯一的 `math.mr`。模块名可以带点：`import obr.sys.math;` 先找同目录集合里的 `obr.sys.math.mr`，再按点映射找 `obr/sys/math.mr`（官方库在编译器旁的 `lib/obr/sys/math.mr`）。`obr::math::abs`、`min`、`max`、`clamp` 各有 `int` 和 `long` 重载，参数与结果类型相同。函数体在 `lib/obr/sys/math.obr`，是源码库，和程序一起编译。同签名函数体已经在时，不再收成内建库展开。`clamp` 小于 `low` 得到 `low`，大于 `high` 得到 `high`，否则得到原值。用户写的同名函数也按参数类型或个数区分。实参完全一致的那一份优先；没有完全一致时，只有一个可以加宽的候选才选用，多个就编译失败。返回类型不参与选择。接口方法同样按参数区分。`export` 和 `.zdll` 里同名多于一份时，符号在名字后面接 `__` 和参数类型，单独一份仍用原来的符号。

`import obr.sys.nas;` 读 `lib/obr/sys/nas.mr`，函数体在 `lib/obr/sys/nas.obr`。使用时要把这个 `.obr` 和程序一起交给编译器，并让 `board.mr`、`memory.mr` 处在搜索路径里。扩展口 2 只走 ZNP2 二进制帧：正文用 `dataBytes`/位元线 raw 内存，文本 JSON 帧按 1003 关闭，不经过 JSON/Base64 正文或逐字节 BigInt。查看、打开、关闭、建目录、删除、改名、`utime`、`meta`、`space` 各用一次 `offer`；读取用 `carry`（句柄、64 位 u64 偏移、个数，单次上界 536870912），`stat64` 返回 u64 文件大小，`statMeta64At` 返回 kind/u64 size/i64 mtimeNs/mode/uid/gid 并把毫秒写入 `statStamp`。写入用 `write64` 16 B 头（verb 16、mode 0、reserved u32、handle u16、offset u64）+ 正文，按约 1 MiB 请求窗分块，长写把已写前缀留在 `wrote`，不把零进展报成成功。目录统一用 `listAt(path, snapshot, cursor, limit, span[byte] raw, *snapshot, *next, *end, *total, *body)`：请求 22 B 头（u64 snapshot@2、u64 cursor@10、u32 limit@18）+ 计数字符串路径；应答写入调用方 raw，25 B 头（snapshot/next/total 三个 u64 与 end u8）+ 31 B 记录头（kind u8、size u64、mtimeNs i64、mode/uid/gid u32、nameLen u16）+ 名字，按名字无符号字节序冻结视图。`listAt` 的 limit=0 是取 total/next/end 的头查询，`release` 丢弃快照；旧固定 67 KiB 目录窗和按 index 的 `readdirAt/readdirCached` 已删除。路径是 `string`，或已经放在位元线上的计数字符串（`statAt`、`statMetaAt`、`statMeta64At`、`openAt`、`mkdirAt`、`unlinkAt`、`utimeAt`、`metaAt`、`renameAt`、`listAt`）；`rename` 的两条计数字符串依次接在 8 B 请求头后。`space` 返回实测已用与可用字节；服务端异步 `node:fs/promises` 实现，单 store/连接 FIFO 队列、显式 flush 落盘，关闭写句柄前先 flush，错误返回状态 8 且不伪报成功。

`import obr.draw.ui;` 读 `lib/obr/draw/ui.mr`，函数体在 `lib/obr/draw/ui.obr`，导入时自动并进这次链接。`pad`、`span`、`alignStart`、`alignCenter`、`alignEnd`、`align`、`advance`、`textWidth`、`lerp`、`ease`、`rgb` 是普通整数运算。`meter` 用跨度、当前值和最大值算出填充像素，最大值小于 1 或跨度小于 0 时失败。`bar` 先画轨道，再从左边盖上这段填充，宽度和 `meter` 是同一段计算。`Align` 是 `long` 枚举，`Start`、`Center`、`End` 分别是 0、1、2。`rect`、`round`、`ellipse`、`bar`、`glyph`、`text`、`clear`、`clip`、`unclip` 收成 `gpu.accel`，`present` 收成 `gpu.present`。`shift(源 y, 目的 y, 高, 宽)` 收成加速操作 43，把颜色目标里一条横带从源 y 抄到目的 y。四个参数都是整数，调用前转成精确浮点。宽为 0 时用整帧宽。高为 0 时成功且不改像素。负数或越出颜色目标时失败且不改像素。源和目的重叠时按调用前的像素抄写。空出来的像素保持原样。`width` 和 `height` 收成 `query`，座位 3 的字段 0 和 1，读已经发布的帧宽和帧高，不提交绘制。`save`、`translate`、`restore` 维护绘制原点，栈深 32，空栈恢复会失败。`frame` 是帧计数。`key` 读新的按下或重复，`enter` 判断键位名是不是 Enter。屏幕坐标左上为原点，y 向下，绘制会加上当前原点。字号小于 2 时字形步进是 1，否则是字号除以 2 再加 1。多出的 1 像素是字与字之间的空隙，墨仍只占字号的一半。字距使步进小于 1 时失败。`shadow` 给之后的 `text` 和 `glyph` 加 1 到 8 层偏移阴影，越远越淡。`noshadow` 关掉它。`title(字号)` 是标题栏高度，字号小于 1 时失败，否则是字号加 8。`below(顶, 字号)` 是下沿。`hit` 判断点是否在矩形内，宽或高小于 1 时是 0。这三份是整数运算，客程序可以调用。`clear`、`unclip`、`present` 的函数体整段是 `__zap__`，调用处先放参数再贴上。其余公开函数是普通 Obr 函数体。不新增中央处理器指令。

`import obr.draw.font;` 只读 `lib/obr/draw/font.mr`。`face`、`select`、`draw` 收成已有的 `gpu.accel`，操作码分别是 40、41、42。整数先 `itof`。`face` 的结果在 `r0`。不解码 UTF-8，也不走固件的 8×8 点阵。没有对应的 `.obr` 函数体。

`import obr.draw.widget;` 读 `lib/obr/draw/widget.mr`，函数体在 `lib/obr/draw/widget.obr`。使用时要把这个 `.obr` 和程序一起交给编译器。`obr::widget::bar` 画闭合的一条选择器，高 28，圆角 6，`open` 不是 0 时用强调色铺底，右侧写 `v`。`obr::widget::row` 画下拉列表的一行，高 26，`on` 不是 0 时铺强调色。宽小于 1 时两条都不画。它们不保存当前项，也不改分辨率。点中与否由调用方用 `obr::ui::hit` 判断。

`import obr.text.text;`、`import obr.proc.proc;`、`import obr.term.console;` 的函数体在同名 `.obr`。使用时和程序一起交给编译器，并让 `board.mr`、`memory.mr` 处在搜索路径里。这三份不进内核链接。计数字符串是长度字加从 `+64` 起、隔 8 位的八位组，整段最长 8192。`obr::text::same` 按码点比较，相同是 1。`span` 是 UTF-8 八位组数。`encode` 写成隔 8 位的 UTF-8。`next` 取出一个标量。`from` 没有函数体，编译器把 `array[long]` 的前若干个码点收成字符串，不合法时停机。`decode` 解开 UTF-8，用 `*ok` 表示成败。`put` 按 UTF-8 写计数字符串，长度字是八位组数。`obr::proc::home` 是本核心的界限。`obr::proc::path` 是请求路径的起点。`obr::proc::args` 是参数块的起点，界限起点之后 512 KiB。`obr::proc::list(home, index)` 是服务 34。路径仍在 `+16384`。它从下标起把这一层放得进字节区的记录一次交回，容量请求 131072 个八位组。`+256` 是条数，`+320` 是八位组数。每条先是 9 个字：名字长度、种类、大小、权限、属主、属组、访问时间、修改时间、状态时间，随后是名字。下一条紧跟名字。下标越过末尾时状态是 2。服务 9 的 `readdir` 仍一次交回一个名字。文件、等待、派生和管道的参数放在这个窗口：`+128`、`+192`、`+256`、`+320`，请求路径在 `+16384`，读写字节在 `+131072`，一次最多 262144 个八位组，`+512` 只给服务 26 回写字体路径。分配、释放、装入和卸下用窗口开头。`obr::con::open` 以只写打开 `/dev/con`，`obr::con::write` 一次最多 4096 个八位组，只把字节放进设备环。`obr::proc::feed` 是服务 40，把环里的字节收成格子，不呈现。`obr::proc::present` 是服务 39。`import obr.sys.print;` 读 `lib/obr/sys/print.mr`，函数体编成 `/lib/obr.sys.print.zdll`，不和程序链在一起。`obr::print::out` 追加八位组，`byte` 追加一个八位组，`text` 追加字符串，`fill` 重复同一个八位组，`flush` 把还留在库里的字节写到描述符 1。缓冲最多 4096 个八位组。换行、缓冲满、`flush`，或 `obr::proc::frame` 和上次记下的拍不同，都会交出已有字节。诊断仍直接写描述符 2。`obr::proc::font` 是服务 26：下标 `-1` 回复系统字体份数，否则 `+128` 是在不在，`+192` 是八位组数，`+512` 是路径。`obr::proc::exit` 是服务 28，交出状态后不再返回。`obr::proc::getcwd` 是服务 29，绝对路径写到字节区，长度在 `+256`。`obr::proc::clock` 是服务 30，`+128` 是从 Unix 纪元起的毫秒。`obr::proc::utime` 是服务 31，按给出的标志改访问时间和修改时间。`obr::proc::ident` 是服务 32，uid、gid、euid、egid 写在 `+128`、`+192`、`+256`、`+320`。`obr::proc::prompt` 是服务 35，只回 0；宿主在 svc 边界记 prompt 事件。`obr::proc::command` 是服务 36，只回 0；宿主在 svc 边界开命令 span。`obr::proc::frame` 是服务 37，返回宿主显示器已经走完的拍，还没发布时是 0。`obr::proc::frameWait` 是服务 38，睡到下一拍并返回那一拍；已经有一份在等则返回 -1。`obr::proc::present` 是服务 39，呈现已经画进命令的那一帧，没有脏行时成功且不交画面。`obr::proc::task` 是服务 33，从给出的下标起找下一个任务。没有更多时回复 2。找到时 `+192` 是这份下标，`+320` 是下一份，字节区前 12 个字是 pid、ppid、状态、核心、uid、gid、euid、egid、地址空间起点、长度、档和名字长度，名字最多 32 个八位组。命令名不在任务的 19 个字里。`stat` 在五个字之后把三个时间放在 `+448`、`+576`、`+640`。返回值就是内核状态，`0` 是成功。

`import obr.sys.oct;`、`import obr.fs.path;`、`import obr.text.line;` 读编译器旁的同名头文件，函数体分别是 `/lib/obr.sys.oct.zdll`、`/lib/obr.fs.path.zdll`、`/lib/obr.text.line.zdll`。调用的文件写 `#DYN`，不把这三份 `.obr` 链进程序。不导入它们的程序仍直接调用内核服务搬字节。`obr::oct::get` 读一个八位组，`put` 按序号写入，`copy` 搬运一段，`eq` 和字符串比较。相邻八位组隔 8 位。`obr::oct` 还有 M-G 的端序原语：`le16/le32/le64`、`be16/be32/be64`，单参 = get（八位组序列 → 值）、双参 = put（值 → 八位组序列），地址是位地址、相邻八位组隔 8 位；实现用乘除不用移位（避开「移位收成 32 位」的现行限制），负数按二进制补码。它们与 packed 结构体字段访问同一字节密度口径。M-B 起四个函数都有 `span[byte]` 形态（缓冲 = 元素位地址 + 元素个数两字）：`copy/eq` 的旧 `(address, count)` 签名转调 span 新实现（逐字节一致），`get(span[byte] buf, long index)` / `put(span[byte] buf, long index, long value)` 标 `@Fails`（下标越界是失败值 code 1），单地址旧形态保留原实现。M-I 起 `zero`/`eq` 补成 mem* 的完整面：`zero(span[byte])` / `zero(address, count)` 是 memset(0)（返回清零的八位组数），`eq(span[byte], span[byte])` / `eq(a, b, count)` 是 memcmp 的完整化（相同 1、不同 0、长度不齐 0），旧 `(address, count)` 形态转调 span 版；`copy/zero/eq` 就是 memcpy/memset/memcmp 的落点，不另立 `obr.mem`。`memory::copy/fill/eq` 是 memory:: 的 (address, count) 包装层 span 形态，随这份头文件发布。`obr::path::norm` 把当前目录和相对路径收成绝对路径，成功返回 0，超过 512 个八位组返回 7，不访问文件系统。`obr::line::editFeed` 往调用方给的一行状态里送一个八位组：0 继续，1 提交，2 空行 Ctrl-D，3 Ctrl-C，4 Ctrl-L，5 制表符。`editInit` 清状态。它不读键盘，也不写屏幕。

`import obr.text.base;`、`import obr.text.hash;`、`import obr.sys.rand;`、`import obr.text.json;` 的函数体在同名 `.obr`，和程序一起交给编译器，不进内核链接。`text` / `read` 做 2 到 16 进制，`hex` 写两位十六进制，`b64` / `unb64` 做 Base64。`mix` 是 djb2。`rand` 是模 4294967296 的线性同余，种子 0 当成 1。`json::parse` 成功返回 1，一次留一棵树。支持 Unicode 转义和代理对、小数、指数；`raw` 取节点原文，`text` 取解码字符串或数字原文，`number` 仅将整数记法转换为 `long`，`quote` 生成带双引号的 JSON 字符串。`import obr.text.sse;` 提供独立的 `SseReader`；用 `init/feed/next/finish` 按块解码 UTF-8，逐事件读取 data。手工编译时请加入 `lib/obr/text/sse.obr`。

## 模块系统（M-J）

### 包目录与模块名

模块名仍是 `import` 写下的点分名，例如 `obr.fs.file`、`obr.a.b`。`import 名字` 在每一处搜索目录里按这个顺序找头文件：

1. 各输入 `.obr` 所在目录、每个 `-I` 目录、编译器旁的 `lib/`（及上一级 `lib/`）里的平铺 `名字.mr`；
2. 同一批目录里的点映射路径。点换成目录分隔符：`import obr.fs.file` 找 `obr/fs/file.mr`，`import obr.a.b` 找 `obr/a/b.mr`，`import pkg.greeting` 找 `pkg/greeting.mr`。

官方库的下一层是组目录，`lib/obr/` 根上不再放模块文件。模块名是 `obr.<组>.<模块>`。`obr.fs.file` 的头文件是编译器旁的 `lib/obr/fs/file.mr`，函数体在旁边的 `lib/obr/fs/file.obr`。平铺 `名字.mr` 与点映射路径同时存在，或不同目录各有一份不同文件，报「模块名对应了两个头文件」。`import obr.sys` 仍解析搜索路径上的平铺 `obr.sys.mr`。`ZerOS-PRO/Resource/User/obr.sys.mr` 继续能被 `import obr.sys` 找到。运行时模块名仍是 `import` 的名字。`#DYN` 程序进入 `main` 前装 `/lib/模块名.zdll`。清单里的 `zdll` 行在完整编译后留下相对路径，装载路径仍是 `/lib/模块名.zdll`。

### 星号导入

`import obr.a.*;` 等于把 `obr.a` 下一层的全部直接子模块各写一次 `import`，按模块名排序。只取搜索路径里 `obr/a/` 目录中的 `*.mr`，模块名是 `obr.a` 加上文件主名。子目录里的更深头文件留在原处，不进入这次 import。这一层没有 `*.mr` 时报「星号导入没有子模块」。源码库的函数体仍按现有清单并进链接。动态库仍是 `#DYN` 导入，函数体不链进程序。

星号只写在模块名末尾。`import obr.*.b;` 报「星号不能出现在模块名中间」。`import *;` 报「不能写成 import *;」。同一个子模块被点名 `import` 和星号各带一次时，只算一次。

正例是 `examples/lib-form/use-num.obr` 的 `import obr.text.num;`，以及 `examples/lib-form/use-stat.obr` 的 `import obr.stat.*;`。星号只展开 `lib/obr/stat/` 里的直接头文件。同目录 `obr/stat/nest/` 里的头不进入这次 import。

### `.mr` 的 import 与转发声明

`.mr` 可以 `import` 其它头。加载按队列做，每个源文件的 import 展开成传递闭包：`pkg.constpack.mr` 里 `import pkg.base` 后，导入 `pkg.constpack` 的源文件同时拿到 `pkg.base` 的声明。头文件常量按依赖后序求值（被 import 的头先于导入者），「头文件常量先于源文件常量」的既有规则不变。循环 import 由已装载集合截断。`.mr` 里的 `deRfun 名字(参数): 返回;` 是转发声明（函数头），`.obr` 里同签名的 `deRfun` 就是它的实现；没有实现的 public 函数头在 `#DYN` 程序里变成导入桩（现状）。`.mr` 不能声明 `class` / `interface`（明确报错，不再静默丢弃）。

### 顶层 public / private

`public` / `private` 从类/结构体成员扩到顶层声明：自由函数、常量、`struct` / `union` / `enum` / `class` / `interface`。写在声明前，**缺省 public**（存量源码零改动）。语义是**模块可见性**：

- 模块身份：`.mr` 的模块名是 import 名；实现文件与它同目录且同名（平铺 `foo.obr` + `foo.mr`，或包 `pkg/foo.obr` + `pkg/foo.mr` 且 import 名为 `pkg.foo`）时，源文件的模块名取头文件名；其它 `.obr` 用去掉扩展名的文件名。
- `.mr` 的 `private` 函数不进入导入方的可见集（调用报「没有函数」），也不生成跨 `.zdll` 的导入桩——private 函数体必须和调用方在同一编译单元。同签名实现随函数头标 private（不能 `export`）。
- `.mr` 的 `private` 类型/常量仍在单元类型表里（布局需要），但导入方在类型解析/常量求值时按模块身份拒绝：「访问私有类型」「访问私有常量」。
- `.obr` 里的 `private` 类型/常量/函数只在本文件（本模块）可用；别的源文件按同一检查拒绝。
- 类成员 `private` 仍按类身份检查（同类方法、`@Friend` 授权类、成员级 `@Friend`）。M-J 起**自由函数获得模块身份**：同模块的自由函数可以访问本模块类型的 private 成员（`vis-freefunc.obr`；Plan 2 的 `bad-vis-freefunc` 反例转正）。别的模块的类方法和自由函数仍要授权。
- `private` 函数不能 `export`（「private 函数不能 export」）。`.mr` 里 `private` 函数头没有函数体时不会生成导入桩。

### 符号稳定承诺

从 M-J 起，`.zdll` / `import` 的符号命名是文档承诺，不再随手改：

1. 全限定名里的 `::` 写成 `_`（`obr::oct::copy` → `obr_oct_copy`）；
2. 同一符号名多于一份时，名字后接 `__` 和参数类型文本（重载后缀）；参数文本含 `out`/`ref` 修饰词与指针指向（M-C 起 `long*` 与 `string*` 不同符号）；
3. 最终符号长度上限 **64 字符**。

符号是编译器私有命名，但上面的映射规则自此稳定；`.zdll` / `import` 的**版本化继续后置**（沿 Plan 1 决定，M-J 不做）。改动这条承诺需要单独的 ABI 版本记录条目。

### `#LINK`（收窄白名单，原样保留）

无 `#LINK` = 同一编译单元内全见；`#LINK` 继续作为**收窄白名单**：`/文件名.obr` 限制调用方文件能调的跨文件函数，`/` 通配全部；按调用方的文件名匹配，行尾回车不参与。内核 12–14 项互指白名单原样保留——内核分层正是这个机制的用例。`#LINK` 不改变模块查找、`.mr` import 或 `private` 的语义；两者正交。

### 只读清单

模块解析和只读清单已经合入。完整编译时，清单还可以有一行本地动态库的相对路径。检查通过后，这条相对路径留在这次编译里，标准输出可以读回。清单不触发编译期动态库装载；本地版本求解已支持（见下），包注册表、网络拉取、热重载仍没有。

头文件旁边可以有同名 `.manifest`：`lib/a.mr` 旁边是 `lib/a.manifest`。编译器只读，不写。没有清单时，实现 `.obr` 仍要出现在命令行上，旧的平铺 `import math` 加 `math.obr` 照旧能编过。没有 `zdll`/`version`/`abi`/`depends` 的旧清单，链接行为和以前一样。任何 Obr 程序都能用，不是内核专用形式。

没有 `zdll` 行时：

```text
# 路径相对本文件
module lib.a
impl a.obr
```

有本地动态库路径时，在同一份清单里加一行。路径相对这份清单，正例是旁边的文件名：

```text
# 路径相对本文件
module lib.a
impl a.obr
zdll a.zdll
```

版本/ABI/依赖元数据（方向 B）：

```text
module lib.a
version 1.2.0
abi 1
depends lib.b >=1.0.0
requires lib.c ^2.0.0 abi 1
impl a.obr
```

拒绝例：

```text
zdll ../a.zdll
zdll /tmp/a.zdll
zdll C:/a.zdll
zdll
zdll a.zdll
zdll b.zdll
registry local
url http://example.invalid/a.zdll
version banana
abi x
abi 9
depends lib.b
depends lib.b >=bad
```

- `module` 只能有一行，且必须等于 import 名。重复报「清单里的模块重复」。
- `impl` 是相对清单的 `.obr`，完整编译（不带 `-c`）时并进同一次链接。文件必须存在。`-c` 通常不读清单（只有带 `@` 版本约束或存在多个候选、需要版本选择时才读）；`impl` 仍只在完整编译并入。
- 官方库组目录里的 `impl` 可以向上一层再进兄弟组，例如 `../text/num.obr`，仍留在 `lib/obr` 下面。再向上，或其它清单里出现 `..`，报「清单路径不能包含 ..」。`zdll` 不接受 `..`。以 `/`、`\` 开头，或盘符后紧跟 `/`、`\`，报「清单路径不能是绝对路径」。空路径、空段、只有 `.` 报「清单路径不合法」。
- `zdll` 至多一行。再写一行报「清单里的 zdll 重复」，两个路径不一样也算写两次。完整编译检查通过后留下这条相对路径，就是清单里写的那一串，不拼目录、不改写。标准输出一行 `zdll 模块名 相对路径`。正例 `zdll a.zdll` 读回 `a.zdll`。没有这一行就不写、也不改链接。`-c` 不读清单，所以也不留下路径、不写这一行。留下之后仍然不打开文件，不要求文件已经存在，不检查后缀，不链进程序，不下载，不热重载。路径也不写进程序二进制。
- 模块名里的 `/`、`\`、空段和 `..` 报「模块名不合法」。
- 同一目录的平铺 `dup.mod.mr` 和目录 `dup/mod.mr` 始终报「模块名对应了两个头文件」；不同 `-I` 目录各有一份**未版本化**头也报旧错；存在版本元数据后按版本求解。
- **版本化导入**：`import 模块 @ "约束";` 是最小语言入口，旧 `import 模块;` 等价无约束。约束支持 `*`、精确版本（`1.2.3`/`=1.2.3`）、`>=`/`>`/`<=`/`<`、`^`、`~` 及逗号合取（`>=1.0.0,<2.0.0`）；版本允许 `1`/`1.2` 缺省补零。不合法报「import 版本约束不合法」；星号导入不能带约束。
- **本地解析器**：搜索每个输入目录与 `-I` 目录，收集同名模块的全部版本候选并读取候选清单（无清单视 0.0.0/ABI 0）；按最高满足全部约束的版本确定性选择，`-I` 顺序不决定版本优先级；约束无法满足报「模块 X 的版本冲突」；同版本多个不同文件报「模块版本歧义」；清单 `depends`/`requires` 自动拉入传递依赖并参与约束，闭环报「模块依赖成环」，找不到报「找不到 X.mr」；旧无版本候选冲突保持旧诊断。`version` 缺省 0.0.0、`abi` 缺省 0；`abi` 至多一行且当前只接受 0..1，超范围拒绝。`depends`/`requires 模块 约束 [abi N]` 的 `abi N` 要求目标模块 ABI 等于 N，不匹配报「模块依赖的 ABI 不兼容」。
- **动态库元数据边界**：`obrc -shared` / `obrld -shared` 在输出库旁写 `<库>.obrmeta`（`obr-module-meta 1`、`module`、`version`、`abi`；由 `-module-name`/`-module-version`/`-module-abi` 指定，缺省取输出名/0.0.0/1）。清单有 `zdll` 且该路径旁存在同名 `.obrmeta` 时，编译器/链接器在完整编译或 `obrld` 重建时核对模块名、版本、ABI 并拒绝「动态库元数据的模块名不一致」「动态库 ABI 不兼容」「动态库版本不兼容」；没有侧车时保持旧行为（不要求文件存在）。运行时 `#DYN` 装载器仍按 `/lib/模块名.zdll` attach，不读 `.obrmeta`（内核/loader 改动留给后续批次，本批次只做编译/链接期检查）。
- `registry`、`url` 仍报「清单里有不认识的字段」。
- 头文件再 `import`、且源文件没有直接 import 的模块，会插到导入者前面再装。已经出现在源文件 import 里的头保持原来的顺序。运行时 `#DYN` 仍装 `/lib/模块名.zdll`，清单里的 `zdll` 不改这条规则。
- 回归：`Toolchain/obr-modules.test.mjs`、`Toolchain/library-const-eval.test.mjs`、CTest `p15c-module-smoke`。

## ZCP3/ZBIN 目标（默认后端）

默认 Obr 编译/链接/归档路径是 ZCP3/ZBIN：`obrc`、`obrld`、`obrar` 不再需要显式 `-zbin`（仍接受 `-zbin`/`-zcp3` 作为兼容别名），实现位于 `src/zcp3/`，容器/指令编码复用 `src/image/{Zcp3,Zbin,ZbinEmitter}.cpp`。旧 ZPB1/ZNB1/ZLO1/ZLA1 链路与 ZZAP 兼容路径通过 `--legacy`/`-legacy` 保留（`build-guest.mjs` 因现有 Obr 用户态仍使用旧位地址/KABI 兼容 ABI，默认客程序构建走 legacy，显式 `--zbin` 选择 ZBIN 客程序，但内核目标始终产出 ZBIN/ZCP3，`--serial` 才保留全旧串行路径；`build-kernel.mjs` 默认 ZBIN，`--legacy` 回退旧内核）：

```bash
obrc zcp3-subset.obr -debug -o app.zbin               # 默认 kind=1 ZBIN 可执行 + app.zbin.debug
obrc -c lib.obr -I . -debug -o lib.zlo                # 默认 kind=4 ZBIN 对象 + lib.zlo.debug
obrc -shared lib.obr -o lib.zbin                      # 默认 kind=2 ZBIN 共享映像（至少一个 export）
obrar r lib.zla lib.zlo --sort name                   # 默认 kind=5 ZBIN 归档（确定性；t 列出成员）
obrld main.zlo lib.zla --entry main --stack 65536 -debug -o app.zbin
obrc --legacy legacy.obr -o legacy.bin                # 旧 ZPB1/ZNB1 后端
```

- `obrld -zbin` 只接 ZBIN `kind=4` 对象和 `kind=5` 归档，按导出/强未解析符号解析归档成员；`--entry` 缺省 `main`，`--stack` 缺省 65536（必须是正的 16 B 倍数），`-shared` 产出 `kind=2`。`-debug` 合并根对象旁的同名 `.debug` 侧车与归档旁侧车 `<归档>.debug` 中的成员映射（新增 `ZbinLinkPlan::objectSpans` 给出对象在合并 CODE 中的指令区间）。
- `obrar r --zbin`（或给 ZBIN 成员时自动识别）写 ZBIN 归档；支持 `--sort input|name`，拒绝非 `kind=4` 成员和嵌套归档；`obrar t` 同时识别旧 `ZLA1` 与 ZBIN 归档。ZBIN 成员旁有同名 `.debug` 时自动写确定性成员映射侧车 `<归档>.debug`（`obr-zbin-archive-debug 1`），`--debug` 要求每个成员都有侧车；成员源位置只在链接 `-debug` 时并入最终 `obr-zbin-debug 1` 侧车，归档二进制本身不变。
- 新目标拒绝不支持的旧选项而不是静默回退：`-zap`、`-S/--source-object`、`-const-base`/`-static-base`、`-c` 与 `-shared` 同用，以及默认 ZBIN 模式下的旧 `ZLO1`/`ZLA1` 输入都会明确报错（用 `--legacy` 走旧链路）。ZBIN 由装入器重定位并统一使用 64 寄存器/字节指针布局，因此 `obrc -zbin`/`obrld -zbin` 将 `-pie`、`-flat` 与非零 `-slot 0..15` 作为构建命令兼容选项接受且不改变镜像字节（不应用旧核心槽/任务窗口地址偏移）；越界 `-slot 16+` 仍明确拒绝；`obrld -zbin` 仍拒绝旧 `--object`，但接受 `--dynamic`/`--dynamic-module` 并对计划中的模块作用域导入做预检（未覆盖的模块在写输出前失败，强 module-0 未解析符号仍由链接计划拒绝）。

### 架构与 ABI

- 每条指令固定 16 B，只使用 `InstructionRegistry.md` 已登记操作码；没有新增专用 CPU 指令。寄存器是完整的 `r0`–`r63`。
- 按 `CallingConvention.md`：`r0` 返回，`r1`–`r8` 传前 8 个参数字（结构体值参数按连续字展平，结构体返回把隐藏目的地址作为首字参数）；超过 8 个字的参数字由调用方按 16 B 对齐压到 `r63` 以下、被调方序言按固定帧大小读回，调用后恢复 `r63`。`r9`–`r31` 易失（后端用 `r9`–`r12`、`r13`–`r16`、`r20`–`r28`、`r30` 作临时/运行时助手寄存器），`r32`–`r60` 被调者保存且不写，`r62` 链接/返回 PC，`r63` 向下生长的栈顶；调用边界和每个栈帧按 16 B 对齐，无红区。
- 调用约定：被调方序言把 `r62` 存入 `[r63+0]`，参数写入固定帧槽；局部槽是 8 B 字槽，表达式中间值用帧内临时槽（编译期计算最大深度）。直接调用用 `const r12, <符号地址>`（对指令 I 字段的 ZBIN `address` 重定位）加 `call r62, r12, 0`，由链接/装入时按符号解析；条件分支用 PC 相对 `jz`/`jnz`，无条件跳转用 `const r30, 0; jz r30, …`。普通过程返回用 `jump r62, 0`；`main` 的收尾清栈后执行 `halt`，返回值留在 `r0`（供独立 ZBIN/ZCP3 运行时可观察）。CODE 首条指令固定为 `nop` 填充，保证任何真实函数/助手地址都非 0，0 专作空函数指针哨兵。
- 指针是字节地址：`(long*)600000000L`、`*p`、`&x` 直接按字节地址调用 `load`/`store`；`load`/`store` 的 `W` 按类型取 1/2/4/8（`byte`/`boolean`、`short`/`ushort`、`int`/`char`/`uint`、`long`/`ulong`/指针/`float`/`double`）。整数赋值、返回、传参和显式转换按类型归一（`byte` 掩 8 位、`boolean` 折成 0/1、`short`/`int` 符号扩展、`ushort`/`uint` 零扩展掩 16/32 位、`char` 归零 32 位、`ulong` 64 位）；有符号和无符号算术不隐式混用，无符号算术按位宽回绕，`byte`/`boolean` 按窄类型归一。
- 浮点：`float` 与 `double` 都按二进制 64 位位型占一个 8 B 字槽，直接用已登记的 `fadd`/`fsub`/`fmul`/`fdiv`/`flt`/`itof`/`ftoi`；`==`/`!=`/`<`/`<=`/`>`/`>=` 走 `__zcp3_fcmp`（`flt` + 位级 NaN 判定，+0.0 等于 -0.0、NaN 不等于自身且所有有序关系为假），`&&`/`||`/`?:`/`if`/`while`/`assert`/`!` 的浮点真值把 -0.0 当假、NaN 当真；整数与浮点赋值/传参/返回/显式转换自动 `itof`/`ftoi`，`memory::loadFloat32`/`loadFloat64`/`storeFloat32`/`storeFloat64` 走对应宽度访存。显式 `-zbin` 放开同一浮点类型的 `<`/`<=`/`>`/`>=`（旧默认后端 Sema 仍按原规则拒绝）；浮点 `%`、位运算、`**` 按定位错误拒绝。
- 函数指针与间接调用：`&函数名` 取本映像代码地址（`const` + CODE `address` 重定位），可存局部/参数/返回/数组元素；间接调用按签名经 `const r12`/装入目标的寄存器执行已登记 `call`，与直接调用共用 `r1`–`r8` 加第 9 字起 16 B 对齐栈参数及调用后恢复 `r63` 的编组逻辑。闭包 `closure(...)` 是两字值（代码入口 + 环境指针），环境在 `__zcp3_alloc` 堆上按捕获字布局；调用把环境作为隐藏第一字参数、判空入口为 0 产生失败值 code 4，捕获在 lambda 函数序言读入帧槽，调试侧车记录 `__obr_closure_N`。除单字实参和 `out`/`ref` 地址字外，ZCP3 还支持按值 `struct`、`@Packed struct`、`union` 与 `span[T]` 参数：聚合逐字展平，可以跨 `r8`/栈边界，被调方修改不影响调用方副本；聚合返回把隐藏目的槽作为第一个参数字，调用结果可立即接字段或下标。`@Fails fn(...)` 的成功/失败传播与空指针调用失败值 code 4 不变。聚合签名精确比较 struct/union 名称与 span 元素类型，错误实参和签名不匹配仍由 Sema 拒绝；legacy 后端仍明确拒绝这些聚合 fn 签名。被取过地址的不可失败函数与 `@Fails` 函数在成功返回前把 `r1` 归零；导入函数/指令函数地址仍由 Sema 拒绝。
- 失败值：`@Fails` 函数 ABI 用 `r1=0` 表示成功、非 0 的 fail 对象指针表示失败；fail 对象放在同一 1 MiB 堆，32 B 布局为头字 +8 `code` +16 `cause` +24 `note`。`fail.of(code[,note])` 构造对象，`throw`/`?`/`f()` 失败检查按最近 `try` → `@Fails` 返回通道（跨函数传播包一层 cause）→ 未接住停机 `r0 = -code` 路由；`try { } catch (fail e) { }` 接收原对象或包装链，失败路径同样执行活动 `defer`。越界 code 1、空 list `pop` code 2、空函数指针调用 code 4。
- 集合 `list[T]`/`set[T]`/`map[K,V]`/`span[T]`：`list[T]` 变量是 8 B 引用，`new list[T]()` 在 1 MiB 堆上建 32 B 头（长度 +0、容量 +8、数据指针 +16、元素步长 +24）；支持标量、指针、`string`、`array`、`fn`、`float`/`double` 以及**聚合元素 `list[struct/union]`**（按结构体/union 字节跨度分配并整值拷贝，`push`/`pop`/`for-in` 按值进出），容量 0→4 后倍增并使用 `move` 搬旧元素，空 `pop` 为失败 code 2，越界为失败 code 1。`set[T]`/`map[K,V]` 同为堆对象（+0 计数、+8 容量、+16 数据、+24 步长/保留），支持 `put`/`get`/`has`/`remove`/`add`/`length` 与下标读写，键支持整数、浮点、字符串，值支持标量与聚合；**当前明确采用 1 MiB 堆内线性扫描 + 容量倍增实现而非哈希表**（`put`/`get`/`has`/`remove` 为 O(n)，不承诺常数时间，哈希表留作后续余量）。`span[T]` 支持 `.data`/`.count`、`sub` 与下标读写/复合赋值/`++`/`--`/`out`/`ref` 实参（越界失败 code 1），在 ZCP3 中按字节地址与真实布局步长工作（标量/指针/枚举/fn、普通 struct `words×8`、`@Packed`/union `bits/8`、long double 16、float32 4；与旧后端的位地址/位步长示例不同）；值元素 `s[i]` 按值读出、`s[i].field` 修改回写底层，for-in 按值复制，`sub` 保持同一元素步长。`array[T, N]` 内联定长数组按元素真实步长连续布局并按 64 位字补齐，`&a[0]` 可与指针/span 互操作。
- 结构体数组元素：`new array[Struct](n)` 按元素字节跨度（普通结构体 `words*8`、`@Packed`/union 的 `ceil(bits/8)`）内联分配并清零，下标读写、整值赋值、嵌套结构体/`@Packed` 成员与 `for-in` 聚合元素（拷入循环变量槽）均按值工作；显式 `-zbin` 下 `array[union]` 与 `list[union]` 元素同样按值内联/拷贝（旧默认后端 Sema 保持原拒绝），`set`/`map` 的 union 键仍拒绝；结构体/数组内嵌 union 仍按原规则拒绝，独立 union 变量/字段按既有字节密度工作。数组/列表越界与非法长度继续停机 `r0=-1`，堆仍固定 1 MiB 零填区。
- 聚合与字符串布局：普通结构体每个字段占一个 8 B 字槽；`@Packed` 结构体与 union 成员按 `Field.width/8` 的 8/16/32/64 位字节密度读写；整值赋值/参数/返回按字节拷贝（packed 只搬 `ceil(bits/8)` 字节，尾部哨兵不被覆盖），使用已登记的 `move` 块指令。字符串对象首字为 `u64` 标量个数，随后 `+8` 起每标量小端 `u32`，与旧布局按字节一一对应；字面量/`const string`/panic 消息进只读 `RO` 段，拼接/`char` 装箱/`sub` 的结果由 `DATA` 内 1 MiB 零填堆分配（`DATA.memorySize > fileSize`，`.heap.ptr` 用 `DATA` 重定位指向 `.heap`）。
- 类与接口：`class` 字段、构造函数（`this` 字段隐式访问与构造链）、`@Destruct` 析构清理、单继承/`@Overwrite` 虚派发以及 `interface` 多实现；`new Class(...)` 在 1 MiB 堆分配对象，虚方法经对象内 vtable 槽调用，接口变量保存对象引用。显式 `-zbin` 下虚派发与接口方法支持标量/指针/引用以及聚合参数/返回值（按隐藏返回目的槽与展平参数字，含超过 8 个参数字时的栈参数字）；旧默认后端接口聚合方法仍由 Sema 拒绝。
- 异步：`async deRfun` 可直接调用；`await expr` 先求值再发出已登记 `yield` 把控制权交还宿主，`ZbinRuntime` 循环 `runSlice` 即继续执行；未实现独立协程栈/取消原语，调度语义由宿主处理 `yield`。
- 静态与失败状态：`static` 局部变量在 `DATA` 分配 16 B（值字+只执行一次的守卫字），入口清零守卫后首次执行声明初始化；`assert`/`panic` 把消息指针和标量长度写入 `DATA` 的 `.panic.ptr`/`.panic.len`，令 `r0 = -1` 后 `halt`。`-zbin` 可加 `--guest-panic`/`-guest-panic` 启用 guest panic ABI：消息按原始 UTF-8 字节（含 `file:line:` 前缀）经 96 B ZCP3 `svc` 信封写入 KABI fd 2（tag 1、op 8 write、object 2、inPtr 指向静态 iovec `(addr,len)`、inCount 1），再发 tag 2、op 4 exit（object 0、inPtr 指向含退出码 255 的 8 B 字、inCount 1）后 `halt r0=-1`；默认裸 ZCP3 panic 仍只写 `.panic.ptr`/`.panic.len` 并 `halt r0=-1`，不产生 `svc`。
- 求值：表达式结果在 `r0`；二元运算把左值保存到帧临时槽再算右值，赋值/复合赋值左值只求值一次（`*p += k`、`a[i] += k` 先保存地址与旧值）；`&&`/`||` 短路，`?:` 走 `jz`。`out`/`ref` 形参槽存地址字，`&x` 给槽字节地址；`defer` 使用槽内 armed 标志与编译期作用域栈，在块退出、`return`、`break`/`continue` 时逆序执行，`return` 先求值再跑 `defer`。
- 块指令与内存内建：`memory::move`/`memory::moveBytes`/`memory::repeat`/`memory::compare`/`memory::span`/`memory::scanv`、`memory::loadOctet/16/32/64`、`memory::storeOctet/16/32/64`、`memory::fence` 在 ZCP3 中按字节地址工作（`memory::loadOctet` 按旧语义符号扩展，其余 load 零扩展）；`move`/`repeat`/`compare` 对负长度或超过 268435456 返回 `-22`、零长度返回 `0` 后落成 `move`/`repeat`/`compare`；`span` 在 `low == high` 时落成已登记 `span`（单字节前缀），一般闭区间走标量回退；`scanv` 先用运行时校验助手按 `Scanv.ts` 规则校验 12 字状态范围与 UTF-8（非法/越界返回 `-22` 且不改状态），再由 `__zcp3_scanv_safe` 在 DATA 临时 12 字状态上以已登记 `scanv` 计算增量、按 `Number.MAX_SAFE_INTEGER` 精确复核行/词/最长行/标量/其他/hits/列并写回，成功返回 0、计数越界返回 `-75` 且原状态不变（不再由 CPU 陷入）；`memory::scan(addr,count,mode,arg)` 支持 mode 0..7（行/词/字符统计、字符计数、其他字节、hits、组合行/词/状态字等），`memory::spread(cells,attrs,src,attr,count)` 展开 8 B cell/attr 对；`memory::hertz(hz)`/`memory::metric(kind)` 在该后端用 DATA 软件影子状态模拟（默认 100000000 Hz，`hertz` 只接受 1..1000000000，成功/`metric` 访问递增 executed，`metric(0)` 返回 Hz、`metric(1)` 返回累计访问数、其他 kind 返回 -1 且不递增；没有新增 CPU 指令，也不等于旧后端硬件内存时钟）；字符串相等用 `compare`（超过 16 Mi 标量走标量回退），字符串拼接/`sub` 载荷搬运用 `move`，聚合清零/数组初始化用 `repeat`。
- 低层内建与原子：`lib/obr.zcp3.mr` 声明 `obr::zcp3::nop/movev/locate/transcode/spreadPattern/vector/submit/complete/waitAny/trapReturn/trapSet/halt/svc/yield` 并直接落到对应已登记操作码；`obr::atomic::load/store/cas/fetchAdd` 与 `memory::fence` 落成 `load`/`store`/`cas`/`fetchadd`/`fence`（按要求忽略 MemoryOrder 参数，按顺序一致口径执行）。`__zap__ { ... }` 在 ZCP3 中接受规范 ZCP3 六字段汇编行（`mnemonic D,A,B,C,W,I`，注释 `;`/`#`），逐行按源码行号定位并直接发出，未知助记符/字段错误按 `文件:行: 函数: ZCP3 backend: __zap__: ZCP3 ...` 拒绝，不接受旧 ZAP 的 `place` 等非 ZCP3 行。
- 安全块降级：`while` AST 在 `src/zcp3/Zcp3Block.cpp` 与 `src/zcp3/Zcp3Transcode.cpp` 中静态匹配并降级为块指令（`-no-block-lower` 关闭，用于标量/块指令对拍）：常量填充→`repeat`、同向拷贝→`move`（错误方向字面量重叠拒绝）、前缀比较→`span`、首次查找→`locate`、字节相等比较→`compare`、字节统计 hits/lines/other→`scan`、32 位向量 `+`/`-`/`*`/`^`→`vector`；普通 `struct`、`@Packed struct` 与 `union` 局部缓冲（`&变量` 基址）都支持上述连续复制/填充/比较/搜索/字节统计模式；只接受局部聚合缓冲或 `<64 GiB` 字面量基址、长度在结构体容量/64 MiB 向量/268435456 上限内、needle 0..127、无 volatile/别名/帧重叠/错误方向重叠的循环，并在运行期检查负索引、空循环、超限、帧与字面量重叠、向量部分重叠、操作数槽落在缓冲内等守卫，不满足时跳回原标量循环。跨块 UTF-8↔UTF-32 字符转换循环也按规范 AST 形态降级（详见下表）：标准 UTF-8↔u32 解码/编码循环→`transcode`（方向 0/1，24 B 目标记录在帧临时槽构造），UTF-8 标量计数/编码状态检查循环→`repeat` 清零状态 + `scan` selector 3，多字节周期模式填充循环→`spread`；低层声明 `obr::zcp3::transcode/spreadPattern(...)` 仍可直接发出对应操作码。局部聚合变量的序言清零、块指令状态/描述符与 transcode 记录使用帧内临时槽。
- 安全块降级对照表（`-no-block-lower` 保留标量对照；任何守卫不满足都跳回原标量循环，保持错误/部分输出语义）：

| 循环形态 | 降级指令 | 守卫 / 别名语义 | 证据 |
|---|---|---|---|
| 常量填充 / 同向拷贝 / 前缀比较 / 首次查找 / 字节比较 / 字节统计 hits·lines·other / 32 位向量 `+ - * ^` | `repeat` `move` `span` `locate` `compare` `scan` `vector` | 局部 `struct`/`@Packed`/`union` 或 `<64 GiB` 字面量；负索引、空循环、超限、帧重叠、needle 0..127、错误方向重叠、部分向量重叠、操作数槽落在缓冲内；volatile/MMIO/动态基址不降级 | `zcp3-block-lowering.test.mjs`（21 组随机/边界，标量 vs 优化逐字节，峰值帧 9360/9408 B）、`c1-block-lowering-extended.test.mjs`、`block-lowering-corpus.test.mjs`、`w40-c1close.test.mjs` |
| 跨块 UTF-8 bytes → u32 标量解码循环（含每字符步长/`cp` 计算；可多段 chunk 连续循环） | `transcode` 方向 0 | 局部聚合缓冲；`i>=0`、`end<=输入容量`、`end-i<=268435456`、`o>=0`、输出容量足够、输入/输出不重叠；`__zcp3_transcode_guard_utf8` 校验完整严格 UTF-8（拒绝非法/过长/代理区/越界/截断）且所需输出不超过容量；否则标量回退；volatile/MMIO 字面量/动态基址/静态重叠不降级 | `w42-c1loop.test.mjs`：有效/非法 UTF-8、截断、跨块字符边界/截断边界、容量不足、负起点、零次、`@Packed`/union、动态/MMIO/volatile/重叠守卫；标量 vs 优化逐字节 |
| 跨块 u32 标量 → UTF-8 bytes 编码循环（1/2/3/4 字节分支；可多段 chunk 连续循环） | `transcode` 方向 1 | 局部聚合缓冲；`i>=0`、`end<=输入容量/4`、`(end-i)*4<=268435456`、`o>=0`、输出容量足够、输入/输出不重叠；`__zcp3_transcode_guard_u32` 校验标量合法（<=U+10FFFF 且非代理区）并计算精确 UTF-8 字节数不超过容量；否则标量回退；守卫同左 | `w42-c1loop.test.mjs`：有效/非法标量、跨块、容量不足、`o` 偏移、`@Packed`/union、动态/MMIO/重叠守卫 |
| UTF-8 标量计数 / 编码状态检查循环（`b<128 || b>=192` 计数） | `repeat` 清零 12 字状态 + `scan` selector 3 | 局部聚合缓冲；`i>=0`、`end<=容量`、`<=268435456`；`__zcp3_transcode_guard_utf8` 校验完整合法 UTF-8 后使用 `scan`，非法/截断回退标量（保留原计数语义） | `w42-c1loop.test.mjs`：有效/非法、跨块边界/截断、动态/MMIO 守卫 |
| 多字节周期模式填充循环（`loadOctet(pattern + i % P)` → `storeOctet(dst + i)`） | `spread`（`I=P`） | 局部聚合缓冲；`i>=0`、`i % P == 0`（相位对齐）、`end<=目标容量`、`<=268435456`；pattern 与目标不重叠；volatile/MMIO/动态基址/重叠不降级；容量或相位不满足回退标量 | `w42-c1loop.test.mjs`：P=3/4、相位对齐/不对齐、容量不足、动态/MMIO/重叠守卫 |
- 服务调用：`obr::os::svc(envelope)` 直接落成已登记 `svc`，把参数当作 8 B 对齐的 96 B ZCP3 请求信封地址（Wire.md 的 `endpoint,generation,queue,tag,op,object,inPtr,inCount,outPtr,outCount,deadline,reply` 12 字），返回状态写入 `r0`；宿主通过 W22 `ZbinRuntime` 的 `platform.svc(envelope,address,core)` 观察/应答，可作为独立 ZBIN 可执行在 `Zcp3Core` 上运行。P6（ZBIN 系统内核）与新旧客程序的边界：系统 ZBIN 内核以 `--heap-bytes 33554432 --bit-address-memory` 构建，低位数值地址经机器物理桥按 legacy 位地址访问主板 RAM/MMIO，外部中断（ZIRQ2）经独立 64 KiB trap 栈与 `zirqTrapEntry` 投递；现有 shipped 用户态仍以 legacy 位地址/KABI 运行，默认 `build-guest` 保持 legacy 客程序输出，`--zbin` 客程序使用 96 B ZKABI2 信封服务，由 `CpuRuntime.handleZcp3SvcHook` 经 supervisor 桥接。
- 平台内建服务信封（W43，`src/zcp3/Zcp3Platform.cpp`）：`src/zcp3/Zcp3Platform.cpp` 把 ZCP3 没有专用操作码的 OS/query/GPU/port/font/UI 调用收成已登记 `svc`，信封布局为 96 B（8 B 对齐，字 0=`0x4f4252` "OBR"、字 1=1、字 2=`0`、字 3=组别、字 4=操作号、字 5=`0`、字 6=参数数组指针=envelope+96、字 7=参数个数、字 8..11=`0`）；参数数组是紧排小端 `u64`，`double` 以 binary64 位型传入，结果写 `r0`。组别：`1=OS`（`schedule/slice/pass/setTag/passTask/take/bound/gate/release/trapArm/trapDisarm/apBoot/apBootCore/apBootDirect/tvbrRead/tvbrWrite/irqMask/irqUnmask/irqEoi/irqNesting/irqWaitGeneration/irqWaitActive/irqWaitArm/irqWaitCancel/irqWaitComplete/irqWaitTake/zapTrapLoad/zapTrapArm/zapTrapDisarm/ipiSend/onlineMask/zapTrapStats/dwell/mmap/munmap/core/install/admit/hertz/capture/restore/attach` 依次为 1..42，`obr::smp::ldAcquire/stRelease/cas/fetchAdd` 为 43..46）、`2=Query`（op1 `query(seat,field,index)`）、`3=GPU`（op1 `accel` 参数 `[op,a,b,c,d]`，op2 `present`）、`4=Port`（op1 `port::state`、op2 `port::char`、op3 `xchg`、op4 `bulk`/`fill`、op5 `offer`、op6 `carry`）、`5=Font`（op1 `face`、op2 `select`、op3 `draw`）、`6=Ui`（op1 `clear`、op2 `clip`、op3 `unclip`、op4 `present`）；UI 私有零散 `__zap__` 助手（`uiInk`/`uiFill`/`uiEllipse`/`uiRoundRect`/`uiScissor`/`uiGlyphDraw`/`uiBand`/`uiCorner`/`uiQuery`/`uiWriteState`/`uiWriteChar`/`uiWriteWord`）分别落到 GPU/query/Port 服务，`uiInk` 与 `clear` 的颜色通道拆分在生成代码里按旧 `uiInk` 的 `/65536`、`/256 % 256`、`%256`、`/65535.0` 规则计算；`obr::text::from` 落到 `__zcp3_text_from` 助手（严格 Unicode 标量校验，非法停机 `r0=-1`）。产品 `CpuRuntime.handleZcp3SvcHook` 已按该信封实现 dispatcher：OS（schedule/slice/pass/take/bound/gate/release/apBoot*/tvbr/dwell/mmap/munmap/core/install/admit/hertz/capture/restore/attach、irqMask/irqUnmask/irqEoi/irqNesting/irqWaitGeneration/irqWaitActive/irqWaitArm/irqWaitCancel/irqWaitComplete/irqWaitTake、zapTrapLoad/zapTrapArm/zapTrapDisarm/ipiSend/onlineMask/zapTrapStats）、Query、GPU（accel/present）、Port（state/char/xchg/bulk/carry/offer）、Font（face/select/draw）与 UI（clear/clip/unclip/present）经既有 CoreDispatch/board host/GPU 命令桥接并回写 Zcp3 内存（W47 `Toolchain/w47-c1intrinsic.test.mjs` 在真实 CpuDispatch Worker/CpuRuntime 产品路径验证）；OS trapArm/trapDisarm/setTag/passTask/SMP 等操作仍报 Unsupported，完整内核/加载器 product wiring 仍属后续范围。
- `main(array[string])`：ZBIN 入口序言发 `OS core`（op36）和 `Query(1,8,core)`（group2 op1）服务取 `home`，读取 `home + 524288` 字节处的内核参数块（参数个数在 +0、各条长度在 +32+i*8、UTF-8 八位组从 +2080 起连续存放），校验个数 0..128、单条长度与总长度 <=8192、严格 UTF-8（拒绝过长编码/代理区/越界/截断），在 1 MiB 堆上构造 `array[string]`；非法时停机 `r0=-1`。无参 `main()` 与带一个 `array[string]` 的 `main(array[string])` 均支持；`-pie` 可执行同样使用该入口。
- `const` 聚合与 `for-in`：`const Struct = Struct{...}` / `const Class = Class{...}` 在 `DATA` 惰性生成静态对象（字段 8 B 槽，class 按 ABI2 写对象头 class ID；字符串字段用 `DATA` 重定位指向 RO 标量串；类引用字段可用 `DATA` 重定位指向另一个 `const` 类对象，但常量结构体暂不支持嵌套结构体字段，`@Packed` 结构体和 union 不能使用常量聚合字面量），`compileExpr`/`compileAddress` 返回对象地址；`for-in` 覆盖 `string`/`array`/`list`/`set`/`map`/`span` 以及实现 `Iterable` 接口的类/接口引用（按对象头 class ID 调用 `hasNext()`/`next()`），列表保持初始长度快照并同时检查当前长度（增长不扩循环、缩短提前结束）；set/map 保持初始键数上限并同时检查当前计数与容量，map 只遍历键、值用 `map[key]` 获取。ZCP3 的 `next()` 可返回 struct、`@Packed struct`、union 或 span；聚合结果经隐藏目的槽返回，每轮按值复制到循环变量，修改副本不会回写源值，聚合类型的种类和名称必须完全一致（span 还比较元素类型）。`break`/`continue`、循环体每轮 defer 与析构 LIFO 不变，array/list/span/string 规则不变。
- 多源符号：唯一名字/导出/导入保持旧符号名；同名同参数签名冲突时，局部函数在 `符号__参数` 后追加清洗后的模块名与函数下标保证唯一，链接型导入/导出/`main` 仍按 `符号__参数` 并让重复强导出继续报错；`ensureImportSymbol` 对 `#DYN` 可传递导入与非 `#DYN` 强导入分别保留模块作用域或 module-0，保证 ZBIN 对象链接仍能解析强符号。
- 确定性：符号、导入和重定位按函数/调用顺序生成并排序（CODE/RO/DATA），归档按输入或名称排序，ZCP3 指令与侧车不含时间戳或宿主绝对路径（调试源文件名按仓库路径/文件名归一）。
- 优化（默认开启，`--no-zcp3-opt` 可关闭 A/B）：生成前按 AST 做保守可达性剪枝（根：`main`、可见导出/`separateExport`、`addressed`、闭包；边覆盖直接/间接调用、虚派发与接口实现、绑定方法、`Iterable`、析构清理、构造失败基类析构和 `__zap__` 引用；`-c` 对象按旧 `keepAll_` 保留所有可发射函数），随后对现有 16 B 规范指令做固定点局部优化（死指令消除、常量/帧槽地址传播与折叠、符号直接调用折叠、帧槽 load 转发、幂等移位/符号扩展合并、寄存器 mov 合并与 CFG 活跃度死代码消除），并同步压缩/重映射调试站点、分支、标号、重定位和符号大小。只使用已有操作码，不改 ZBIN 格式/ABI/旧后端；含 volatile 访问的函数区间禁用内存转发。20 个真实示例/夹具实测合计 25995→20964 条指令、415920→335424 B（减少 19.4%），详见 [docs/Zcp3Optimization.md](docs/Zcp3Optimization.md)。

### 已支持的 Obr 子集

- 函数：`deRfun` 顶层普通函数及 `@Fails` 函数，形参含 `out`/`ref`、`string`/`array`/`list`/`fn` 引用、`struct`/`union` 值参数，展平后超过 8 个参数字走 16 B 对齐栈参数（构造、直接调用、函数指针间接调用、虚派发、接口派发同一 ABI），标量/浮点/指针/字符串/数组/列表/函数指针/聚合或 `void` 返回；`main()` 与 `main(array[string])` 入口；`-c` 对象把 `export`、`separateExport`（头声明实现）和 `main` 导出，其余为本地符号；`-shared` 导出 `export`/`separateExport`。
- 类型/值：`byte`、`short`、`int`、`long`、`ushort`、`uint`、`ulong`（`usize` 等价 `ulong`、`isize` 等价 `long`）、`float`、`double`、`boolean`、`char`、多层指针 `T*`/`T**`/`T***` 等（含只读 `const T*`/`const T**`/`const volatile T*`）、`string`、`array[T]`（含结构体/`@Packed` 结构体/union 元素）、`array[T, N]`（内联定长数组，可嵌套，支持结构体/`@Packed`/union 元素）、`list[T]`（含 `list[struct/union]`）、`set[T]`、`map[K,V]`、`span[T]`（含 `.data`/`.count`/`sub`/下标/复合赋值/++/--，ZCP3 支持 struct/@Packed/union/long double/float32 值元素）、`fn(...)`/`@Fails fn(...)` 函数指针、普通/`@Packed` `struct`、`union`、`class`/`interface` 引用与 `new Class(...)`、`undefined`/`null` 字面量、整数/浮点/布尔/字符/字符串字面量（含 `U`/`UL`/`LU`/`ULL` 无符号后缀）、`const` 标量/`const string`/`const` 结构体与类聚合字面量、`using Alias = Type;` 类型别名；字符串/数组/列表/集合/Map 变量是 8 B 引用；结构体是值。
- 语句：块、局部与 `static` 声明（未写初值置 0；静态只初始化一次）、`if`/`else`、`while`、`for`（条件可省）、`switch`/`case`/`default`/`fallthrough`（整数、枚举与字符串选择子）、`goto`/标号、`for-in`（`string`、`array`/`list`/`set`/`map`（array/list 含聚合元素，set/map 拒绝聚合键，map 只遍历键），以及实现 `Iterable` 的类/接口引用；`next()` 含 struct、`@Packed struct`、union、span 聚合元素返回）、`break`、`continue`、`return`、`try`/`catch (fail e)`、`throw`、`defer`、`assert`、`panic`、`async`/`await`、表达式语句。
- 表达式：名字、一元 `+ - ! ~ * &`（`&` 取变量/字段/下标/指针变量地址，`&函数名` 取函数指针）、`++`/`--`（前缀/后缀）、赋值 `=` 与复合赋值 `+= -= *= /= %=`（变量、字段、数组/列表/span 下标、`*p`、`out`/`ref`）、二元 `+ - * / % & | ^ << >> >>> == != < <= > >= && ||`（整数与浮点算术、浮点 `==`/`!=` 与本后端放开的浮点关系）、字符串 `+`（`string`/`char` 组合，含 `char` 装箱）、字符串 `==`/`!=` 按标量内容、`length(字符串/数组/列表/集合/Map/定长数组)`、字符串下标与 `.sub(起点,个数)`、`fail.of(code[,note])`、失败传播调用 `f()?`、函数指针间接调用 `f(...)`、三元 `?:`、标量/浮点/指针显式转换（包括 `(long*)地址`）、`new array[T](n)`（标量/指针/字符串/嵌套数组/结构体元素，整数长度为负或过大停机 `r0=-1`）、`new list[T]()`/`new set[T]()`/`new map[K,V]()`/`new Class(...)`、`push`/`pop`/`put`/`get`/`has`/`add`/`remove`/`sub`、字段/下标成员访问、结构体与 packed/union 值拷贝、`await`、直接调用已定义函数或对象/共享模式下的外部函数、`memory::*` 上述内建（含 `scan`/`spread`/`scanv`/`hertz`/`metric`）、`memory::fence`/`halt`/`obr::os::yield`/`obr::os::svc`、`obr::atomic::*` 与 `obr::zcp3::*` 低层内建、平台内建服务降低的 `query`/`obr::os::*`/`obr::smp::*`/`gpu::*`/`port::*`/`xchg`/`bulk`/`carry`/`offer`/`obr::font::*`/`obr::ui::*`/UI 私有助手/`obr::text::from`、规范 ZCP3 行的 `__zap__` 语句。
- 存储：局部变量、静态变量、字符串/数组/结构体成员、字节指针读写；`load`/`store` 宽度随类型；自动生成 `RO`（字符串/消息）与 `DATA`（静态槽、panic 状态、堆指针与 1 MiB 零填堆）段及 `CODE`/`RO`/`DATA` 地址重定位；对象/归档/链接保持确定性并合并各对象的 RO/DATA 与重定位。

### 未支持（均带 `文件:行: 函数: ZCP3 backend:` 定位报错，不静默回退）

旧 ZAP 风格（非 ZCP3 六字段规范行）的 `__zap__` 行（如 `place` 等旧助记符；`defer-order.obr`、`dtor-sweep.obr`、`zapcall.obr` 仍按定位错误拒绝；已装 `matrixrain.obr` 与 `Kernel/Init/errscreen.obr` 的旧 `__zap__` `query`/`xchg` 包装已迁移为普通 Obr 调用）、全局/顶层变量（Obr 顶层无全局变量语法）、`-zap` 文本；浮点 `%` 已由只含已登记浮点指令的 `__zcp3_fmod` 运行时助手降级（浮点关系/位运算/`**` 语义按上文限制）；`fn(...)` 局部变量声明已由解析器直接识别（`fn-cast.obr` 可编译）；`obr::text::from` 以外的 libc/printf 类封装或通用 guest 退出码/输出 API 仍不提供（仅有上述平台服务信封与 `--guest-panic` 的 fd 2 写 + exit 255 通道）；`set`/`map` 明确为 1 MiB 堆内线性扫描实现而非哈希表；`span[T]` 按 ZCP3 字节地址/字节步长，旧后端按位地址书写的示例不代表 ZCP3 地址；`memory::metric`/`memory::hertz` 为后端软件影子模型；`obr::os::take` 出参写回与 OS/Query/GPU/Port/Font/UI 平台内建 envelope（含 IRQ/zapTrap/IPI/onlineMask 操作）已由产品 `CpuRuntime` dispatcher 桥接（W47 验证）；OS trapArm/trapDisarm/setTag/passTask/SMP 类操作仍未实现；归档成员若编译时没有旁侧 `.debug` 侧车，链接时保持空源位置（有侧车时已并入 `<归档>.debug`）。默认 `obrc`/`obrld`/`obrar` 已切到 ZBIN/ZCP3，旧 ZPB1/ZNB1/ZLO1/ZLA1 与 ZZAP 通过 `--legacy` 保留；全部 226 个 guest 构建目标均可用 ZBIN 编译，`build-guest.mjs --zbin --full --verify` 生成 224 个 provisioned ZBIN 映像（含 `-driver` kind=3 驱动与 `.zdll` 共享库，provision 校验通过；其中 `-driver` kind=3 驱动仅完成编译/打包/缓存校验，当前产品默认 `build-guest` 仍用 legacy 后端产出可运行的 ZPB1 `.zo` 驱动，因为 shipped 驱动源码依赖位地址 home 窗与 legacy KABI 服务号 57/170/171，ZBIN 客运行时是字节地址/96 B ZKABI2 信封且未桥接这些服务，`--bit-address-memory` 只改内存助手步长/内联、不改变 `svc` ABI 或客地址空间映射）；`build-kernel.mjs` 默认生成 ZBIN kind=1 内核并在 headless 真机路径通过 legacy 客程序 shell 启动与命令闭环（`echo ok`/`id`）；由于 shipped Obr 用户态源码仍使用旧位地址 home/KABI 布局，`build-guest.mjs` 默认保留 legacy 客程序，ZBIN 客程序以 `--zbin` 构建并用 96 B ZKABI2 信封服务（W33/W39/W47 验证 OS/Query/GPU/Port/Font/UI 与 guest svc）；修复用户自定义 `halt(long)` 函数被零参 `halt` 内建捕获的冲突（10 个 bin 命令）；420 个非 `bad-` 示例独立编译通过 269（W40 为 100），余下 151 中 142 个是 `-host` 配套替身/非独立夹具（无 `main` 或多源覆盖库符号），9 个为 6 个非独立库套件示例与 3 个旧 `__zap__` 行。

### 调试映射与测试

- `obrc -zbin -debug` 写 `<输出>.debug`，格式与 `zbin-tool`/`zbinView`/`debugSidecar`/imageView/preview 相同的 `obr-zbin-debug 1` JSON 侧车：逐指令 `file`（归一源路径）、`line`（语句行）、`function`、规范反汇编 `text`、16 B 对齐 `pc`/`codeOffset`，并带 CODE 的 `fnv1a64` `codeHash`；`zbin-tool debug <image> --sites <tsv> --sidecar` 可逐字节重建同一侧车。W42 跨块字符转换循环降级由 `Toolchain/w42-c1loop.test.mjs` 在真实 `-zbin` / `-no-block-lower` 编译、`zbin-tool debug --text` 反汇编与 `ZbinRuntime` 执行上对拍，并报告标量/优化机器码条数与峰值帧字节（39 个语料 + 14 个守卫负例；机器码 24,247→32,681 条、块指令 118→168 条，标量/优化峰值帧均 2,208 B，新增 8 个帧临时字与只读校验助手无栈帧）。
- 优化回归：`node Toolchain/obr-zcp3-efficiency.test.mjs` 覆盖死函数剪枝、各可达性根、与 `--no-zcp3-opt` 的运行时 A/B 等价、确定性与调试侧车行映射、对象/归档/链接/共享/驱动兼容及真实示例体积阈值；`node Toolchain/obr-zcp3-efficiency-bench.mjs` 复现 A/B 统计。
- 回归：`ctest` 的 `zcp3-obr-check`（`tests/zcp3-obr-check.cmake` + `tests/zcp3-subset.obr`/`zcp3lib.*`/`zcp3main.obr` + `zcp3-full.obr`/`zcp3-panic.obr`/`zcp3strlib.*`/`zcp3strmain.obr` + W30 `zcp3-w30.obr` + `zcp3-fn-aggregate.obr` + W35 `zcp3-w35.obr`/`zcp3-w35-intrinsics.obr`/`zcp3-w35-guest-panic.obr` + W40 `zcp3-w40.obr` + W43 `zcp3-w43-platform.obr`/`zcp3-w43-main-args.obr`/`zcp3-w43-lang.obr` + W44 `zcp3-w44-platform.obr`/`zcp3-w44-fmod.obr`）与 Toolchain 的 `npm run zcp3:obr:test --prefix Toolchain`、`npm run zcp3:obr2:test --prefix Toolchain`、`npm run zcp3:block:test --prefix Toolchain`、`npm run w40:c1close:test --prefix Toolchain`、`npm run w42:c1loop:test --prefix Toolchain`、`npm run w43:c1default:test --prefix Toolchain`（`Toolchain/w40-c1close.test.mjs` 覆盖全部 56 条注册操作码的 Obr 可写形式、汇编/反汇编/步进和源码/错误定位，以及归档成员调试侧车、归档/共享库确定性、共享只读映射、W40 语言缺口运行时；`Toolchain/w42-c1loop.test.mjs` 覆盖跨块 UTF-8↔UTF-32 解码/编码、UTF-8 标量计数与多字节模式填充循环降级、随机/边界/非法/截断/容量/重叠/volatile/MMIO/动态别名对拍及机器码/峰值帧统计；`Toolchain/w43-c1default.test.mjs` 在 `ZbinRuntime`/`Zcp3Core` 上执行 W43 平台服务信封、`main(array[string])` 映射参数块（含中文 UTF-8 与非法参数停机）、`const` 聚合、`Iterable`（含 struct 聚合返回、循环副本隔离、`break`/`continue` 与 defer/析构顺序）/列表/数组 `for-in`、重复局部符号命名、`-pie`、`#DYN` 模块导入与 `obrld --dynamic/--dynamic-module` 预检）覆盖真实 Obr 源码经 CLI 编 ZCP3/ZBIN、解码/反汇编逐条对拍、对象/确定性归档/链接、调试侧车与 imageView/preview、确定性、非 ASCII 路径以及定位负例/禁止旧选项/无静默回退；新回归在 W22 `ZbinRuntime`/`Zcp3Core` 上实际执行扩展程序（含 `zcp3-fn-aggregate.obr` 的 struct/packed/union/span 聚合参数与返回、跨 r8/栈边界、嵌套间接调用、立即字段/下标、`@Fails` 与空指针 code 4，以及 `zcp3-w30.obr` 的浮点/函数指针（含超过 8 个参数字的栈参数、out/ref、嵌套调用与空指针 code 4）/`@Fails`/`try`/`list`/结构体数组、`zcp3-w35.obr` 的类/接口/虚派发/构造析构/span/map/set/聚合列表/async/scan/spread、`zcp3-w35-intrinsics.obr` 的低层内建/原子/队列/`svc`、`zcp3-w40.obr` 的规范 `__zap__`/union 元素/接口与虚派发聚合参数返回/>8 参数字/浮点关系/软件 metric+hertz/scanv 溢出 -75，及真实 `examples/fn-table.obr`、`examples/fail-value.obr` 得到 `r0=0`）、panic 失败路径（默认读取 `.panic.*` 消息；`--guest-panic` 解码 write fd2 + exit 255 的 96 B `svc` 信封与 iovec 原始 UTF-8 字节）以及 `obr::os::svc`/queue hook，并校验跨对象 RO/DATA/静态/助手重定位以及旧默认 `ZPB1`/`ZNB1` 输出两次编译逐字节一致；`zcp3-block-lowering.test.mjs` 对 21 组边界/随机循环（含 struct/@Packed/union 连续复制、填充、比较、搜索、字节统计与向量循环）同时用 `-zbin` 与 `-zbin -no-block-lower` 编译执行，逐字节比较局部缓冲/结果并统计机器指令数、块指令数与峰值帧字节，另验证动态基址/MMIO/超限/高位 needle/副作用/方向重叠等守卫保持标量；同时保留旧默认 `ZPB1`/`ZNB1`/`ZLO1`/`ZLA1` 冒烟。

## ZCP3 工具（当前范围）

`zcp3-tool`（与 `obrc` 同目录构建）复用 `src/image/Zcp3.cpp` 的 56 条已登记操作码表和指令编解码库，提供 `asm`、`disasm`、`step`、`map`、`registry` 子命令；`--sites <tsv>`（每行 `line<TAB>file<TAB>function`，与指令一一对应）把源行/文件/函数接入反汇编、步进和错误定位。`asm` 错误报文件行号、指令序号、PC 与字段；`step` 接受 `--reg rN=<value>` 并用同一编解码器计算下一 PC、分支与链接。`zbin-tool` 复用 `src/image/ZbinEmitter.cpp` 构建/归档/链接 ZBIN 五类容器与 `obr-zbin-debug 1` 侧车。

普通 Obr 的 `memory::move/moveBytes/spread/repeat/span/scan/scanv/compare/sum16` 已在 `memory.mr` 声明，显式堆 `memory::alloc/free` 也随该声明头发布（仅 ZCP3/ZBIN 可执行/驱动支持，legacy/-shared 明确拒绝）；legacy ZAP/ZPB1/ZNB1 链路为 `memory::sum16` 写出 `sum16 r0, r1, r2, r3`；默认 ZCP3 后端同样支持 `memory::scan`/`memory::spread`（经助手/已登记块指令）以及 `lib/obr.zcp3.mr` 声明的 `locate/transcode/vector/movev` 等低层内建。**默认 Obr 编译产物是 ZCP3/ZBIN（可执行/共享/驱动/对象/归档五类）；`--legacy` 保留旧 ZAP/ZPB1、原生 ZNB1 与 `ZLO1`/`ZLA1` 链路（当前 ZCP3 覆盖上面列出的 Obr 子集，剩余限制见上）**；`zcp3-tool` 是现有 ZCP3 编解码/登记表的独立工具桥。
