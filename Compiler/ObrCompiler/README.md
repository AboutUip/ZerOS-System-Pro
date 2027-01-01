# Obr 编译器

`obrc` 生成 ZCP3 指令和 ZBIN 映像。`obrld` 链接对象和归档，`obrar` 创建或列出静态归档。`zcp3-tool` 处理指令，`zbin-tool` 检查容器及反汇编。五个工具只支持 ZCP3/ZBIN，旧对象和归档需要从源文件重新构建。

## 独立构建与复验

从仓库根运行。需要 CMake 3.25+、Ninja、C++20 编译器（Windows 可用 MinGW-w64）、Node.js 22+ 和 npm。完整 CTest 使用 `Toolchain` 锁文件中的 esbuild 加载仓库的 ZbinRuntime 与 Zcp3Core。测试使用临时目录，不需要客根、服务端口或本地基准文件。已安装依赖时可跳过第一条命令。

```sh
npm ci --prefix Toolchain
cmake -S Compiler/ObrCompiler -B build/obr -G Ninja -DCMAKE_BUILD_TYPE=Release -DOBRC_OUTPUT_DIR=build/obr/bin
cmake --build build/obr --parallel 5
ctest --test-dir build/obr --output-on-failure -j 3
```

`OBRC_OUTPUT_DIR` 以执行 cmake 的当前目录为基准；也可直接给绝对路径。未指定时五个工具写入 `Compiler/ObrCompiler`，请在保留本机已有工具时指定独立目录。只构建工具的环境可在配置时加 `-DBUILD_TESTING=OFF`，这不包含测试验证。项目内的快捷构建入口为 `Compiler/ObrCompiler/build.ps1` 与 `Compiler/ObrCompiler/build.sh`，使用对应的 CMake 预设。

Windows 的 `build.ps1`（包括 `-NoTest`）还会把 `libgcc_s_seh-1.dll`、`libstdc++-6.dll` 和 `libwinpthread-1.dll` 放到同一工具输出目录。它以 CMake 缓存中实际选定的 C++ 编译器为准，先查编译器同目录，再用该编译器的 `-print-file-name` 查询；找不到会报错。给 SDK 或发行流程提供已构建的 Windows 工具时，请保留这三个 DLL。

Windows 五个工具均从宽字符命令行读取参数，内部文件名、模块路径和诊断使用 UTF-8。`unicode-paths` 测试覆盖带空格、汉字和非 BMP 字符的目录、源码、清单、调试侧车、日志和输出。

安装完整工具组时，将 `OBRC_OUTPUT_DIR` 下这五个宿主工具置于同一 `bin/`，Windows 动态链接构建还需配套的宿主运行库。不要从不同构建批次混配。工具目录外的标准库用显式 `-I` 指定；供项目脚本选择时，把 `ZEROS_ZBIN_OBRC` 或 `OBRC` 指向该批次的 `obrc`。SDK 的 `bin/` 和完整发行包的工具组是不同产物，不能假定 SDK 自带两个检查工具。

## 编译、链接和检查

沿用上述构建目录，Windows 可在工具名后加 `.exe`。以下命令在仓库根运行。使用项目外的编译器时，对导入标准库的程序显式添加 `-I Compiler/ObrCompiler/lib`；`import memory;` 另需 `-I ZerOS-PRO/Hardware/Memory`。

```sh
build/obr/bin/obrc --version
build/obr/bin/obrc Compiler/ObrCompiler/examples/arith.obr --debug -o build/obr/arith.zbin
build/obr/bin/zbin-tool debug build/obr/arith.zbin --text
build/obr/bin/obrc -c Compiler/ObrCompiler/tests/zcp3lib.obr --debug -o build/obr/lib.zlo
build/obr/bin/obrc -c Compiler/ObrCompiler/tests/zcp3main.obr --debug -o build/obr/main.zlo
build/obr/bin/obrar r build/obr/lib.zla build/obr/lib.zlo --debug --sort name
build/obr/bin/obrar t build/obr/lib.zla
build/obr/bin/obrld build/obr/main.zlo build/obr/lib.zla --entry main --stack 65536 -debug -o build/obr/app.zbin
build/obr/bin/obrc --lint Compiler/ObrCompiler/examples/arith.obr --diagnostic-format=json
```

`arith.zbin` 的 `main` 返回 70，链接示例 `app.zbin` 返回 0。`zbin-tool debug` 反汇编代码，实际执行需使用 ZCP3 运行时。`zcp3-tool asm/disasm/step/map/registry` 针对指令流，使用 `--sites` 时每条指令对应一行 `行号<TAB>文件<TAB>函数`。

| ZBIN kind | 用途 | 生成方式 |
|---|---|---|
| 1 | 可执行映像 | `obrc` 或 `obrld` 默认输出 |
| 2 | 动态库 | `-shared -o mod.zdll`，另写 `.obrmeta` |
| 3 | 受限驱动 | `-driver`，需按驱动角色装载 |
| 4 | 可链接对象 | `obrc -c`，每次一个源文件 |
| 5 | 静态归档 | `obrar r`，成员为 kind 4 |

`obrld` 至少需要一个根对象；归档只按未解析的静态符号提取成员。`#DYN` 的模块导入保留到装载期。容器角色由头部决定。`--debug` 为编译产物保留源位置；链接时用 `-debug` 合并对象与归档的侧车。

### 示例的运行环境

`examples/program.obr` 是分离实现的例子，完整编译时同时传 `examples/math-impl.obr`。`examples/` 中需要进程服务的案例使用公开库接口，`#DYN` 的依赖库要由装载器按模块名提供。涉及文件、进程、账号或设备的样例需要相应的测试数据、权限与隔离环境；编译成功不表明该环境已经就绪。示例中的具体返回值是测试条件，不保证任意系统状态下返回 0。

`single-backend` 检查不支持的输入、监督原语和独立执行的示例。`tools/golden-check.mjs` 是可选的同源产物对照工具：在临时副本中设置 `OBRC` 后，先用 `--write` 写本地记录，再无参数运行。它记录输出和诊断，不能替代运行时测试。

## 入口与检查范围

用户入口 `r1` 指向 `argc, argv, envc, env, kernelBinding` 五个 u64。`main(array[string] args)` 按 `(字节地址, 字节数)` 解码 UTF-8，`main()` 可忽略参数。`r61` 指向共享线程头。正常返回发 exit；panic 尝试向 fd 2 写诊断并以 255 退出。无绑定的独立运行保留 r0 并 halt。固件和内核使用 `--freestanding` 编译入口源文件。详情见 [入口 ABI](docs/Zcp3Entry.md) 和 [调用约定](../../Documents/Protocol/PhysicalHardware/Cpu/CallingConvention.md)。

- [CLI](docs/CLI.md) · [诊断](docs/Diagnostics.md) · [Lint](docs/Lint.md) · [优化与安全边界](docs/Zcp3Optimization.md)
- CTest 覆盖协议源与常量、指令和容器、正反例、模块清单、静态与动态链接、异常与清理、优化对拍、入口及路径。进程服务由测试钩子检查，实际权限、调度和回收在系统集成阶段验证。
- 代码位置：`src/parse`、`src/module`、`src/sema`、`src/type` 处理前端；`src/zcp3` 负责生成和优化；`src/image/Zbin*`、`src/image/Zcp3*` 负责容器与指令；`src/support` 提供 CLI、诊断、符号命名与宿主路径处理。

## 语言与布局

ZCP3 地址与指针步长以字节计。语言布局查询 `sizeof`、`offsetof` 和 `alignof` 的结果以位计；不能直接当作字节地址增量。`sizeof` 表示存储跨度，`alignof` 表示值的自然宽度。例如普通 `byte` 局部变量占 64 位槽，`byte*` 每次递增 1 字节。

### 跨模块常量求值

跨模块头文件常量求值已修复：Sema 先登记全部常量的名称、模块归属、私有性和是否来自头文件，再按声明顺序求值；求值头文件常量时遇到另一个模块尚未求值的头文件常量，会在完成访问检查后按需递归求值（支持任意层 `import`、`obr::` 限定名、循环引用检测——互指报「常量循环引用」，并保存/恢复当前模块与头文件上下文）。只有头文件常量引用另一个模块的头文件常量会触发按需先折；同一模块内后向引用、源文件常量之间的后向引用、头文件引用源文件常量和私有常量访问仍按原规则拒绝（分别报「常量只能使用字面量、枚举或已定义常量」和「访问私有常量」）。`obr.fs.binary` 的 `const long MaxBytes = obr::stream::MaxBytes;` 已可独立编译，回归见 `Toolchain/library-const-eval.test.mjs`（覆盖嵌套跨模块头、公开库头、同模块前向、头引用源、私有常量和循环引用）。

标量显式转换按目标位宽截断：`int` 保留低 32 位并按有符号解释，`short` 保留低 16 位，`byte` 保留低 8 位，`ushort` / `uint` / `ulong` 分别保留低 16 / 32 / 64 位并按无符号解释（有符号与无符号互转保留同一低位位型，例如 `(uint)-1L == 4294967295U`），`char` 保留低 21 位并拒绝超出 `U+10FFFF` 的值，`boolean` 按非零为真。浮点转整数向零截断，NaN、Inf 或超出 64 位范围运行时停机；无符号整数转 `float`/`double` 按无符号值零扩展。当前后端把 `float` 和 `double` 都存成二进制 64，两者之间的显式转换不改变位型。

`array`、`list`、`set`、`map` 不是关键字。`new array[long](长度)` 在堆上分配，长度是负数时运行时停机。`new list[string]()`、`new set[long]()`、`new map[string, long]()` 不要参数。它们都是一个 64 位引用，可以作参数、返回值和字段，`==` 比的是引用，`null` 可以赋给它们。结构体元素按值存取（装箱副本）；集合的键不能是结构体（`set[Pair]`、`map[Pair, ...]` 编译失败），集合后面再写 `*` 会拒绝。列表用 `push` / `pop`，集合用 `has` / `add` / `remove`，映射用 `has` / `put` / `get` / `remove`。已有的键再 `add` 不变，`put` 只换值。没有这个键时 `get` 停机，`remove` 则什么都不做。映射还可以写 `m[k]` 和 `m[k] = v`，分别和 `get`、`put` 一样：读出当前值，没有这个键就停机（版本 2 是失败值 code 3，未接住时终止且 `r0` 是 -3）；写入时已有的键换值，个数不增加，没有的键就放进去。集合没有下标，写出来编译失败。正例是 `examples/map-index.obr`（写入、读回、覆盖已有键）和 `examples/map-index-miss.obr`（缺键停机）；`examples/bad-set-index.obr` 仍然编译失败。没有垃圾回收。两侧都是 `string` 时，`==` 和 `!=` 按 Unicode 标量内容比较：同一引用相等，两份空字符串相等，标量不同为假。未写初值的 `string` 和赋成 `undefined` 的 `string` 是空引用 0；空引用与空引用相等，空引用与任何字符串对象不相等，包括 `""`。`null` 字面量不能赋给 `string`，也不能和 `string` 比较。类引用、接口引用、函数指针、整数、枚举和集合的 `==` 不变。比较用已有指令，同一引用先走引用相等，其余整段标量一次比完。

ZCP3 还能把局部 `span[byte]`（含 `.data + 常量偏移`）上的规范 `while` 循环降级为 `repeat`、同向复制 `move`、前缀比较 `span`、首次查找 `locate`、字节比较 `compare`、字节统计 `scan`。循环入口快照相关 `.data/.count`；起始下标非负、空循环、块长上限、各 span 剩余容量、MMIO/当前帧及操作数槽重叠都有运行时守卫，任一失败就跳回完整原标量循环，保留逐字节部分输出与原有错误语义。动态复制只在目标不高于源或范围不重叠时走块指令，错误方向重叠回退；volatile 不降级。裸地址、其他元素类型及 vector/transcode/spread 不在这次扩展内。

### 指针算术/下标与显式堆

- 指针算术与指针下标只在默认 ZCP3/ZBIN 后端支持。普通 `T*`（点类型为标量 byte/short/int/long/ushort/uint/ulong/float/double/char/boolean、指针、结构体、`@Packed struct`、union，枚举取其底层宽度）支持 `p + n`、`n + p`、`p - n`（n 为整数或 char；拒绝浮点/指针），同点类型 `p - q` 返回 `long` 元素差；`p[i]` 读写并可按既有指针左值规则用于赋值、复合赋值、`++`/`--`、`out`/`ref` 实参。`p += n`、`p -= n`、`++p`、`--p` 同样支持；`volatile T*`/`volatile T**` 保留 volatile 层，`const T*`/`const T**` 保留只读层（算术结果仍只读，写解引用仍拒绝，见「只读指针（const T*）」与「多级指针（T** / T***）」）；无符号元素类型的步长同样取自然值宽：ushort 2、uint 4、ulong 8。类/接口引用、string/集合、函数指针不做指针算术并明确拒绝。多级指针（`T**`/`T***` 等）外层按元素 `T*`/`T**` 指针槽步长 8 字节移动/下标：`pp + n`、`pp[i]`（返回 `T*` 左值）、`pp[i][j]` 继续解引用，同点类型 `pp - qq` 返回元素差；`++`/`--`/`+=`/`-=` 同样按外层步长 8 移动。步长按 ZCP3 字节地址的真实布局：byte/boolean 1、short 2、int/char 4、long/float/double/指针 8、普通结构体 `words×8`、`@Packed` 结构体 `bits/8`、union `bits/8`。原始指针算术不做隐藏边界检查（安全切片仍用 `span[T]`）；空指针/越界解引用与既有 `*p` 同一停机/失败口径，不另造失败对象。回归见 `Toolchain/obr-pointer-memory.test.mjs`、`Toolchain/obr-multilevel-pointer.test.mjs`。
- 显式堆沿 `memory::*` 声明体系，`ZerOS-PRO/Hardware/Memory/memory.mr` 声明 `memory::alloc(long bytes): byte*` 与 `memory::free(byte* block): long`（仅 ZCP3/ZBIN 可执行/驱动；`-shared` 在 Sema 拒绝，`-c` 对象随可执行/驱动链接兼容）。`alloc` 成功返回至少 16 字节对齐、清零的载荷；`bytes <= 0`、对齐上取整超限或 DATA 堆耗尽返回 `null`（不 halt、不损坏堆）。`free(null)` 是无害空操作，成功返回 0；未对齐/越界/内部指针/重复释放/非 alloc 指针/块头或块尾魔数或容量损坏返回 `-22`，不破坏堆。块布局为 32 B 块头（alloc/free 魔数、requested、capacity、空闲链 next）+ 载荷 + 16 B 块尾（魔数 + capacity 校验）；容量 16 字节向上取整，空闲块确定性 first-fit（LIFO 插入）复用，释放大块可按 48 B 额外开销加 16 B 最小载荷切分余块。显式堆块与编译器 bump 分配（内部 `__zcp3_alloc`，字符串/集合/闭包/fail 等自动对象）共用同一 DATA 堆高水位、互不踩踏；显式 `free` 只回收显式块，不回收任何自动分配对象（无 GC 边界不变），自动分配耗尽仍保持既有 halt `r0=-1`。所有 helper/数据符号都在映像内，对象/归档/链接兼容，现有 ABI 与跨映像指针规则不变。回归见 `Toolchain/obr-pointer-memory.test.mjs`。

#### 临时对象的堆检查点

独占语言堆的一段代码可以用 `memory::heapMark()` 建立检查点。返回正票据，无法分配标记时返回 0。原线程按后进先出顺序调用 `memory::heapRewind(ticket)`，成功返回 0，清零和回收这段时间内分配的自动对象及显式块；错误、过期、乱序或异线程票据返回 `-22`。每层有独立的显式空闲链，不能在内层释放外层块。`memory::heapAvailable()` 给出连续未分配字节数，不含空闲链表。

适合解析一个报文、处理一批临时数据。调用者必须保证临时对象没有逃逸，包括被重分配过的容器、全局或静态缓存、闭包捕获、异常以及传给其它模块的指针。若解析过 JSON，先用 `obr::json::reset()` 清除当前文档和暂存引用。回收前把要保留的结果复制到检查点外的固定缓冲区。检查点只影响本编译单元的 DATA 堆，不能撤销外部写入，也不会自动关闭句柄、释放匿名映射或回收其它编译单元的分配。调用期间其它线程不得使用同一语言堆。`-shared` 禁止使用此接口。

### namespace / using（前端名称解析）

- 语法：`.obr` 与 `.mr` 顶层都可写 `namespace 名 { ... }`，支持嵌套与重复打开；块内允许现有顶层声明（函数，含泛型、`@Fails`、`async`、`closure`/lambda；`class`、`interface`、`struct`、`union`、`enum`、`const` 等，`.mr` 仍按既有规则只收函数头/struct/union/enum/const）。函数体/普通块/类/结构体等内部不能再写 `namespace`；`namespace` 前不能写 `public`/`private`；`import` 只允许文件顶层，不能写进 namespace 块。`using` 只能写在文件顶层或 namespace 块顶层（前不能写可见性或 `;`），两种写法：`using app::math::add;` 引入单个名字（函数重载集合、`class`/`interface`/`struct`/`union`/`enum` 类型、`const`、枚举值如 `using app::Color::Red;`）与 `using namespace app::math;` 引入目标命名空间的名字候选。同一位置还可写类型别名 `using Alias = Type;`（名字不能带命名空间限定，目标为目标类型或限定类型名；细则见「类型别名（using Alias = Type;）」）。`using` 是上下文保留关键字（`Lexer`/`Tok::Using`），不支持 `public using`、块内 `using`；泛型类型别名 `using A[T] = ...;` 明确拒绝（留作后续）。
- 查找顺序固定（不依赖文件/import/声明遍历顺序）：1 局部变量/参数/类型参数（类方法里的 `this` 字段仍按原规则优先）；2 当前及外层 namespace 的显式声明（内到外；文件根的本文件声明算显式）；3 本文件词法链上的单名 `using`（内层作用域优先）；4 本文件词法链上的 `using namespace` 候选（多个不同目标合并后按重载/歧义判定）；5 全局/导入声明（文件根的头文件声明）。类型位置（含集合/泛型/`new`/cast/`sizeof`/`offsetof`/`alignof`/枚举值）与表达式位置共用同一套解析；`using 名字;` 与 `using namespace` 只对所在文件的所在 namespace 作用域生效，不从 `.mr` 泄漏/重导出给导入方，也不改变被引入实体的全限定名/符号/mangle/ABI（仍按 `::`→`_`）。类型别名例外：`.mr` 里声明的 `using Alias = Type;` 随头文件对导入方可见（按全限定名或导入方自己的 `using` 使用），`.obr` 类型别名只在声明文件内可见、不跨源文件泄漏；别名在 `combine` 前由 `src/type/Alias.cpp::resolveTypeAliases` 展开为真实目标类型，不改变目标类型的 ABI/mangle/符号。
- 冲突与诊断：同文件同作用域用 `using` 把同一短名指向不同目标报 `using 冲突` 并列出全部候选；完全相同的 `using` 重复书写幂等。未知命名空间、目标不是命名空间、命名空间里没有该成员、引入类/接口成员、引入 private 声明（跨模块）都在 `using` 所在行报 `文件:行:`。同一优先级出现多个不同目标且无法唯一确定时报 `有歧义：候选 a::X、b::X`（类型、常量、调用、取函数地址），候选按全限定名排序；显式声明按上述优先级遮蔽 `using namespace` 候选。`.mr` 声明按头文件作用域规范化类型后与 `.obr` namespace 实现做既有签名匹配；版本化 `import`、public/private、多条 `.obr`/对象/归档/共享库/驱动沿用既有规则。

### 无符号整数族（ushort / uint / ulong）

- 类型：新增 `ushort`（16 位）、`uint`（32 位）、`ulong`（64 位）三种无符号整数；`usize` 与 `ulong` 是同一个类型，`isize` 与 `long` 是同一个类型（同类型、同重载、同 mangle、同字面量口径，不另建独立类型；`sizeof(usize)=sizeof(ulong)`、`alignof(isize)=alignof(long)=64`）。不提供 `u8`/`u16`/`u32`/`u64` 等固定宽度别名。`byte` 仍是 8 位独立类型，保持不与其他数值隐式混用的隔离。
- 字面量：整数后缀大小写不敏感。`U` 是 `uint`（超出 32 位在词法阶段报 `line N: U 字面量超出 uint 范围`）；`L` 仍是有符号 `long`（超出 63 位正数报 `L 字面量超出 long 范围`）；`UL` / `LU` / `ULL` 是 `ulong`（完整 64 位范围，包括 `18446744073709551615UL`）。任何字面量超过 64 位无符号上限都在词法阶段报 `line N: 整数字面量超出 64 位范围`。无后缀整数字面量按值自动落类型：`<= 2147483647` 为 `int`，`<= 9223372036854775807` 为 `long`，更大的为 `ulong`；`0x` 十六进制同样规则。
- 上下文与混用：有符号和无符号整数禁止隐式混用（算术、位运算、关系/相等、移位、赋值/初值/实参/返回/字段/集合元素），错误信息为 `有符号和无符号整数不能隐式混用，要显式转换` 或目标赋值诊断，带 `文件:行:`。无符号之间只允许安全加宽 `ushort → uint → ulong`，二元算术取更宽的无符号类型；无符号窄化和有符号↔无符号改变都必须显式转换。无后缀整数字面量在无符号目标/运算中若值落在目标范围（含 `ushort s = 65535;`、`s + 1`、复合赋值右侧字面量）会按该无符号类型适配；带 `U`/`UL` 后缀的字面量类型固定，不能隐式收窄到更窄无符号类型。`byte` 的隔离规则不变。
- 运算：无符号算术、位运算、一元 `-`/`~` 按位宽回绕（`ushort`/`uint` 结果掩到低 16/32 位，`ulong` 64 位自然回绕）；比较、`/`、`%`、`>>`、`>>>` 按无符号语义；左移结果保持无符号类型并按宽度掩码；常量折叠与运行时一致。移位计数：`ushort`/`uint` 左值沿用 mod 32，`ulong`（含 `usize`）用 mod 64；有符号既有移位行为不变。除零/取余零在常量折叠报错，运行时按既有错误口径。无符号之间可比较（包括不同宽度无符号）；有符号与无符号关系运算拒绝。
- 显式转换、常量与枚举：`(ushort)` / `(uint)` / `(ulong)` / `(usize)` / `(isize)` 为标量显式转换，按目标位宽截断/零扩展，与有符号互转保留低位位型（`(uint)-1L == 4294967295U`、`(long)1UL == 1L`）；转 `float`/`double` 按无符号值解释。`const` 支持三种无符号类型，按目标范围检查（溢出报 `常量超出 ushort/uint/ulong 范围；需要截断请显式转换`）。枚举底层可写 `enum E : ushort / uint / ulong`（`usize` 等价 `ulong`），枚举值按底层范围检查；`int` 枚举仍拒绝直接写无符号字面量常量（`int 枚举不能写无符号常量`），`switch` 无符号选择子的 case 也做范围检查。
- 布局/容器/泛型：`sizeof` 仍按槽粒度 64 位；`alignof` 为 `ushort 16`、`uint 32`、`ulong/usize 64`；`@Packed` 结构体/union/`span[T]` 按自然值宽（2/4/8 字节）存取，`offsetof` 按位计；ZCP3 指针算术步长 `ushort* 2`、`uint* 4`、`ulong* 8`。数组/列表/集合/映射、`for-in`、`span`、泛型实例、接口、闭包（ZCP3）、`const` 聚合和 `sizeof`/`alignof`/`offsetof` 均支持无符号类型。

### 类型别名（using Alias = Type;）

- 语法：在 `.obr` 或 `.mr` 的文件顶层 / `namespace` 块顶层写 `using Alias = 类型;`（与其它 `using` 同一位置，前不能写可见性）；别名名字不能带命名空间限定，目标可以是内置类型、已有的 struct/union/enum/class/interface、集合/`span`/函数指针/`closure`、带 `const`/`volatile` 的指针、限定名类型或另一个类型别名；支持别名链（`using A = B; using B = C;`）。`using Alias = ...;` 可出现在 namespace 内，随后按该 namespace 的全限定名或 `using` 引入使用。
- 展开时机与可见性：Sema 的 `combine` 之前由 `src/type/Alias.cpp::resolveTypeAliases` 全局解析并展开为真实目标类型，别名本身不进入类型表/ABI/符号/mangle；`.mr` 中声明的别名随头文件对导入方可见（可用于导入方的变量、字段、函数签名、`new`、cast、泛型实参、`sizeof`/`alignof`/`offsetof`、`const` 聚合等），`.obr` 中声明的别名只在声明它的源文件内可见，不泄漏到同一链接的其它 `.obr`。头文件别名参与版本化 `import`/清单/对象/归档/链接，`.mr` 头用别名写的函数头与 `.obr` 实现用展开后的真实类型写的签名按规范化目标类型匹配；共享库导出边界同样按真实目标类型生成符号。
- 可用位置：局部变量/参数/返回值/字段/结构体成员、`array`/`list`/`set`/`map`/`span` 元素、`fn(...)`/`closure(...)` 签名、cast、`new`、`sizeof`/`alignof`/`offsetof`、`const` 聚合字面量、泛型实参和泛型基名（如 `using BoxGen = Box; BoxGen[uint]`）。别名可包装只读指针（`using Ptr = const long*;`）并继续沿用只读规则；别名也可直接指向多级指针（`using PP = long**; using TP = long***;`），在变量/参数/返回/字段/集合/泛型实参等位置展开。在已解析为指针的别名上再追加 `*`（旧写法 `using P = long*; using Q = P*;`）仍保留原有限制并报 `只接受一层指针`；需要多层请直接写 `using Q = long**;`。
- 诊断（均带 `文件:行:`）：成环报 `类型别名成环 A`；重复定义报 `类型别名重复定义 A`；与已有类型/命名空间/常量/函数同名分别报 `类型别名与已有类型/命名空间/常量/函数同名`；与 `using` 引入同名报 `类型别名 X 与 using 引入同名（using 冲突）`；目标未知、目标是命名空间、常量或函数报 `类型别名目标不是类型...`/`未知类型 ...`；别名用内置类型名或保留名（`span`/`fail`/`sizeof`/`offsetof`/`alignof`）报错；`using V = void;` 报 `类型别名不能指向 void`；`using Q = P*;`（P 已是指针）报 `只接受一层指针`；`using namespace A;` 的 A 是类型别名报 `using namespace 的目标不是命名空间...`；对别名再带泛型实参会报 `类型别名 ... 不能带泛型实参`。泛型类型别名 `using A[T] = ...;` 暂不支持，解析期明确报 `泛型类型别名暂不支持（后续）`。

### 只读指针（const T*）

- 语法：类型位置支持 `const T*`（点类型只读）与 `const volatile T*`；`volatile const T*` 也接受并规范化为 `const volatile T*`（类型文本/重载/mangle 同一）。`const` 只能修饰指针类型（`const 只能修饰指针类型，要写 const T*`），`volatile` 仍只允许单字标量点类型（含 `ushort`/`uint`/`ulong`）。多级只读指针 `const T**`/`const T***` 按同一前缀写法自然扩展，const 作用于整条解引用链的最终点类型 `T`，分层规则见「多级指针（T** / T***）」。旧的文件级/局部 `const 类型 名字 = 初值;` 常量声明保持不变；局部声明开头的 `const T* p`/`const T** pp` 由前瞻与旧 const 声明消歧，`const long K = 6L;`、`const string S = ...;` 继续工作。
- 只读规则：只读指针的解引用结果不可写：`*cp = ...`、`*cp += ...`、`(*cp)++`/`--`、`cp[i] = ...`、`cp.field = ...`、结构体字段解引用继承只读、只读字段成员写入都报 `只读指针指向的值不能修改`；只读解引用也不能作 `out`/`ref` 实参（`只读指针指向的值不能作为 out/ref 实参`）。指针变量本身可重新赋值（`cp = ...` 允许）；`null`/未初始化零仍可赋值与比较。只读位沿指针算术/下标/`++`/`--`（ZCP3）结果保留，沿结构体字段/集合元素/泛型实参/函数返回值传递。多级 `const T**` 的中间指针槽 `*pp` 可写但类型是 `const T*`（不能写入 `int*` 等不兼容类型），`**pp`/终点的 `T` 只读不可写。
- 转换：`T* → const T*` 隐式允许（初值、赋值、返回、实参、字段、集合、泛型、函数指针/接口/闭包签名均可）；反向 `const T* → T*` 隐式拒绝并报 `只读指针不能隐式转成可写指针，要显式转换`；多层 `T** → const T**` 隐式拒绝并报 `可写多层指针不能隐式转成只读多层指针，要显式转换`（防 const 漏洞）；反向 `const T** → T**` 同样报只读指针错误。显式强转 `(T*)cp`/`(const T**)pp`/`(T**)cpp`（同点类型同层数）作为低层写出口允许，是逃逸只读约束的唯一通道。`volatile` 位仍按既有规则逐位匹配：`volatile T* → const volatile T*` 允许（只加 const），`volatile` 与普通指针之间隐式互转仍拒绝（`volatile 指针和普通指针不能隐式互转，要显式转换`），涉 volatile 的显式转换仍只在同点类型之间放行；`volatile T**` 按链式 volatile 处理（见多级指针节）。`const` 指针参与函数签名与重载区分（`f(long*)` 与 `f(const long*)`、`f(long**)` 与 `f(const long**)` 是不同重载）；接口实现的方法签名必须精确匹配 `const`，否则报未实现接口方法。

### 多级指针（T** / T***）

- 语法与表示：`T` 后可连续写任意多个 `*`（至少支持 `T**`、`T***`；词法 `**` 在类型位按两个 `*` 计）。统一表示为 `TypeKind::Ptr` + `ptrDepth`（层数，`0` 按一层兼容）+ 基点 `pointee/typeName` + `constPointee/volatilePointee`；一层与旧表示/输出完全一致。`sizeof`/`alignof` 任何层指针仍为 64 位槽/8 字节自然宽度；类型文本、重载、接口签名与 mangle 使用层数文本（`long*` 旧文本不变，`long**`/`long***` 区分并稳定）。
- 解引用与地址：`*pp` 产生 `T*` 左值，`**pp` 产生 `T` 左值（任意层同理），支持读/写/复合赋值/`++`/`--`/`out`/`ref` 实参；`&p`（`p` 为 `T*`）得到 `T**`；`&` 支持已有变量/指针变量/字段/下标/`*p` 左值形状（定长数组整值、span 整值仍拒绝；类引用/接口/集合/回调/闭包变量的既有 `&` 地址字用法继续兼容，仅作地址字传 span 或转整数，不开放为可声明的多层指针目标）。`null` 可赋给任意层指针，`==`/`!=` 支持同点同层指针互比与 `null`，不允许不同层或不同点类型隐式比较；整数/整数地址用显式转换 `(int**)地址`、`(long***)0` 进入指针，指针间显式转换保留（涉 volatile 仍限同点同层）。
- `const` 分层：前缀 const 作用到整条解引用链的最终目标 `T`；`const T**` 中 `*pp` 是中间指针槽（可写，类型 `const T*`，即 `*pp = &x`/`*pp = cp` 这类安全赋值允许，但 `**pp` 读写被拒并报 `只读指针指向的值不能修改`；`**pp` 作 out/ref 实参也被拒）；`const T**` 不能隐式接收 `T**`（报 `可写多层指针不能隐式转成只读多层指针，要显式转换`），`const T**` 也不能隐式退回 `T**`；显式 `(const T**)`/`(T**)` 强转作为低层逃逸通道。`const volatile T**` 与 `volatile const T**` 归一化为 `const volatile T**`。
- `volatile` 分层：`volatile T**`/`volatile T***` 采用链式 volatile——沿解引用链每一层的读写（含中间指针槽与最终 `T`）都按 volatile 访问发射（保守且不静默丢 volatile）；`volatile` 与普通指针（含多层）隐式互转仍按既有规则拒绝，显式转换只在同点同层放行。
- 目标限制：一层保留既有规则（`string*` 支持；`class` 名本身是指针、`interface` 本身是引用、`void`、集合、`span`、`fn`/`closure` 拒绝；`array[T]*`/`array[T,N]*` 拒绝）。二层及以上只接受标量/结构体/`@Packed struct`/union/枚举作为最终目标；`string**`、类/接口多层、集合/span/fn/closure、`void` 均带 `文件:行:` 明确定位拒绝（如 `多级指针不能指向 string`），不会静默放行。结构体/@Packed/union/类字段、集合元素/键值、`span[T**]`、`array[T**, N]`、泛型实参、fn/closure/interface 签名、out/ref/reference 均支持多层指针。
- 泛型/别名：泛型参数 `T` 替换为指针时，模板文本 `T*`/`T**` 按层数合并（`T=long*` 的 `T*` 得 `long**`，`T**` 得 `long***`），`sizeof(T*)`/`sizeof(T**)` 恒按指针槽宽 64 计算；别名直接写 `using PP = long**;` 可用，旧别名指针再拼 `*` 仍按旧诊断拒绝。

`enum 名字 { 甲, 乙 = 4 }` 的底层类型默认是 `int`。`enum 名字: long { 甲 }` 的底层类型是 `long`；也可写 `enum 名字: ushort / uint / ulong { ... }`（`usize` 等价 `ulong`，`isize` 等价 `long`），无符号底层枚举值按对应 16/32/64 位无符号范围检查，`int` 枚举仍拒绝直接写无符号字面量常量（`int 枚举不能写无符号常量`）。没写的值从 0 递增。`= 值` 是常量表达式（字面量、`名字::值`、本枚举里更早的裸名值、`sizeof` / `offsetof` / `alignof` 与它们的常量运算），解析期存初始化式、Sema 按声明序折值；跨枚举引用先折被引用的枚举（DFS），成环报「枚举值循环引用」。`int` 枚举不能直接写 `L` 后缀的 long 字面量，也不能超出 `int`。枚举值表达式不引用文件级 `const`（枚举先于常量求值）。`名字::值` 是这个整数常量，编译期变成立即数。同一枚举可以互相赋值；枚举可以赋给相同或更宽的整数；不同枚举不能互相赋值。目标类型是枚举时不接受隐式整数：赋值、初值、实参、返回、`switch` 的 case 和集合元素都要写 `名字::值`，或显式转换 `(枚举名)表达式`。`(枚举名)表达式` 按底层整数转换，结果带着枚举名；同宽度的 `long` 枚举转换不增加指令。`+` `-` `*` `&` 以及紧跟着的 `(` 仍是括号。`fail.of` 的状态是整数，整数和枚举值都可以传。

`for-in` 对数组、列表、集合、映射、切片、字符串或 `Iterable` 求值一次。映射遍历键，集合与映射不保证排序。字符串按 Unicode 标量遍历。`switch` 不隐式贯穿非空分支；显式贯穿使用 `fallthrough;`。

类支持单继承、构造链、`@Overwrite`、接口派发和受 `@Friend` 限制的私有成员。`@Destruct` 标注无参数、返回 void 的析构方法。`defer` 与自动析构按注册逆序执行，涵盖正常作用域退出、提前返回和失败传播。`@Fails` 声明可失败函数；使用 `throw fail.of(code)` 抛出失败，`try` / `catch (fail e)` 处理或以 `?` 传播。`panic` 及失败的 `assert` 不可恢复。

`#VERSION` 可以不写；不写时用 `obrc -version`，缺省 `2`。显式的 `1` 或 `2` 不能高于 `-version`。同一个编译单元不能混用 1 和 2。`#LINK` 用 `/` 或 `/文件名.obr` 限制跨文件调用，按调用方的文件名匹配，行尾的回车不参与匹配。未写初值的局部变量置 0。`undefined` 可以赋给基础类型，布尔上下文为假；`null` 在布尔上下文为假。`static` 变量只在第一次执行到声明时赋初值，之后保持原值。指针可嵌套到任意层（`int**`、`long***` 等），每层指针值都是一个 64 位 字节地址；多层语义见「多级指针（T** / T***）」。

## float32 与 long double

Obr 新增两个只在默认 ZCP3/ZBIN 后端提供的真 IEEE 浮点类型：

- 语法与文本：`float32` 单记号，`long double` 两记号；字面量后缀 `F32`/`f32` 与 `LD`/`ld`；不带后缀浮点仍是 `float`/`double`（真 binary64，既有 ABI 不变）。十进制字面量支持 `e/E` 指数，解析与常量折叠用真实目标精度并最近偶数舍入。
- 布局/ABI：`sizeof(float32)=32`、`alignof(float32)=32`，packed 字段宽 32 位，`span[float32]` 与 `float32*` 步长 4 字节；普通局部/参数/普通结构体字段占 1 个 64 位槽，值只保留低 32 位规范位型且高 32 位清零。`long double` 为 binary128（16 字节）：`sizeof(long double)=128`，按 Obr 两字值规则 `alignof(long double)=64`，packed 字段宽 128 位，`span[long double]` 与 `long double*` 步长 16 字节，普通结构体字段占 2 个 64 位槽，参数按两个 64 位字传递，返回走隐藏目的槽 ABI；低字在前、高字在后。
- 语言支持：类型别名、`const` 常量与结构体常量、重载、泛型函数/类、`namespace`/`using`、接口、`fn` 函数指针、闭包、调试侧车、`sizeof/alignof/offsetof`、显式转换、四则运算、比较、复合赋值、`++/--`、一元 `+/-` 与 `!`、三元表达式、局部/参数/返回、结构体、`@Packed` 结构体、union、数组、列表、`span`、指针、`set[float32]`、`map[float32, T]`（含 `long double` 值）均支持；提升顺序 `long double > double > float > float32 > long > int`。
- 限制：`float32`/`long double` 的 `%` 与 `**` 编译期拒绝；`long double` 类字段、`set[long double]`、`map[long double, ...]` 键、`static long double`、`volatile long double*` 明确拒绝；`switch` 的 `case` 仍只接受整数常量；`map` 下标仍只支持 `=`；ZCP3 的 `span` 下标支持复合赋值/`++`/`--`；`@Packed` 结构体的常量聚合字面量沿用既有拒绝规则（运行时字段赋值支持）。`long double` 的 map 值为支持的聚合装箱值。
- 运行语义：binary32/binary128 最近偶数舍入、保留次正规数和有符号零；NaN 结果规范化（binary32 `0x7fc00000`、binary128 `0x7fff8000000000000000000000000000`）；比较有序（NaN 的 `==`/`<`/`<=` 为假，`!=` 为真）；浮点除零不陷入；浮点转有符号整数向零截断，NaN/非有限 INVALID，越界 OVERFLOW；转无符号拒绝负数/NaN/非有限与越界（OVERFLOW/INVALID）。
- 硬件/协议：ZCP3 新增 `f32op`（54）与 `f128op`（55，D/A/B 为连续寄存器对基址且 ≤62），子操作和字段约定见 `Documents/Protocol/PhysicalHardware/Cpu/ZCP3.md`、`InstructionRegistry.md` 和 `CallingConvention.md`；旧 `fadd/fsub/fmul/fdiv/flt/itof/ftoi` 的 binary64 语义与 ABI 保持不变。
- 回归：`Toolchain/obr-float-types.test.mjs`、`Toolchain/obr-backend-matrix.test.mjs` 的 `float32_long_double` 行，以及 ZCP3 硬件 `zcp3-exec.test.mjs` 的 54/55 指令语义测试。

## 内联定长数组 array[T, N]

`array[T, N]` 是内联定长数组值类型（N 必须是正整数整数字面量；多维写成嵌套 `array[array[T, M], N]`，行主序连续），与堆集合 `array[T]` 的引用语义、`new array[T](n)` 和下标规则分开。

- 布局：元素按真实布局字节步长连续排列（标量/指针/枚举按自然宽度，普通 struct `words×8`、`@Packed struct`/union `bits/8` 向上取整，float32 4、long double 16，嵌套定长数组按内层数组补齐后的存储字节数），元素之间无额外填充；整个数组值按 64 位字补齐。`sizeof(array[int, 4])` 是补齐后的存储跨度（位，128），`alignof` 是元素自然宽度（位），`offsetof` 是普通结构体字段的 64 位字槽位偏移。
- 元素类型：标量、指针、枚举、普通 struct、`@Packed struct`、union 或嵌套定长数组；string/堆集合/接口/fn/closure/span/void 拒绝。局部变量/参数/返回值/普通结构体字段/嵌套数组/array、list 元素与 map 值按值拷贝，不分配堆对象、无 GC、无对象头；类字段、union 成员、`@Packed` 结构体字段、`static`、局部 `const`、`new array[T, N]`、整值取址和 `array[T, N]*` 明确拒绝（无数组字面量）。
- 下标/遍历：`a[i]` 读/写/复合赋值/`++`/`--`/`out`/`ref` 实参，常量与变量索引都支持；`length(a)` 返回 N；for-in 每轮复制元素值。负索引或 i≥N 是失败值 `code = 1`（try/@Fails 接住，未接住沿用既有失败链），定长数组无空引用、N 必须大于 0。
- 指针/切片互操作：`&a[0]` 返回首元素地址，可交给指针算术/解引用、`const T*` 和 `span[T](&a[0], N)`；嵌套数组用 `&a[i][0]`。别名、泛型、namespace/using、结构体字段、集合元素、对象/归档/链接、驱动和调试侧车兼容。
- 后端：默认 ZCP3/ZBIN 完整支持。回归见 `Toolchain/obr-inline-array.test.mjs` 与矩阵 `inline_fixed_array` 行。

## 值元素切片 span

`span[T]` 继续是两字值类型（元素字节地址 + 元素个数），ZCP3 起元素步长按真实布局字节宽度，支持 `span[Struct]`/`span[@Packed struct]`/`span[union]`/`span[long double]`/`span[float32]` 以及所有既有定宽标量、指针、枚举和 `fn(...)` 元素。

- 步长：byte/boolean 1、short/ushort 2、int/char/uint/float32 4、long/ulong/float/double/指针/fn 8、long double 16、普通 struct `words×8`、`@Packed struct`/union `bits/8` 向上取整、枚举取底层宽度。
- 读写与值语义：`s[i]` 读/写/复合赋值/`++`/`--`/`out`/`ref` 实参；值元素 `s[i]` 按值读出（修改副本不回写底层），`s[i].field = v`、字段复合赋值/`++`/`--` 直接回写底层，`s[i] = v` 整值回写同一类型；`s.sub`、`.data`/`.count`、for-in 按真实步长工作，for-in 每轮复制值，底层写入对后续迭代可见；下标/子切片越界是失败值 `code = 1`。
- 支持范围与后端：`span[T]` 元素类型只接受标量、指针、类引用、枚举、`fn(...)`，ZCP3 另外接受 struct、`@Packed struct`、union、long double、float32；string/集合/接口/void/定长数组/嵌套 span/closure 拒绝。ZCP3 接口/fn/closure 聚合签名可按既有规则收/返回 `span` 值。回归见 `Toolchain/obr-span-value-elements.test.mjs` 与矩阵 `span_value_elements` 行。

## 元组与标准值类型 Option/Result

元组语法 `tuple[T1, T2, ...]`（至少两个元素，允许异构类型与嵌套），构造表达式 `(e1, e2, ...)`（至少两项，从左到右各求值一次；单元素 `(e)` 仍是括号表达式），并支持 `var (a, b, ...) = expr;` 元组解构（RHS 求值一次、按值复制到当前作用域多个变量）。两者和 `Option[T]`、`Result[T, E]` 都由内联聚合值承载（合成 struct 布局；无堆分配、无 GC、无对象头），复用既有结构体值通道完成按值复制、参数展平、隐藏目的槽返回、结构体字段、数组/list/map 值、泛型、别名、namespace/using、闭包/函数指针/接口聚合签名。`tuple`/`Option`/`Result` 只按类型位的 `名字[` 形态识别，不作为无条件保留字。

- 布局：元组每元素占连续 64 位字槽（long double/span/closure 两字，普通 struct/`@Packed`/union/定长数组按自身存储跨度），`sizeof` 为字槽跨度（位），`alignof` 为元素最大自然宽度（位）。`Option[T]` 为 tag 字 + `T` 存储，`Result[T, E]` 为 tag 字 + `T`/`E` 存储（tag 0=None/未初始化，1=Some/Ok，2=Err），payload 的多字值完整复制。类字段、union 成员、`@Packed` 字段、`static`、`const`、集合键沿用结构体聚合的拒绝/限制口径。
- 访问：`t[i]` 只接受编译期常量下标（字面量/常量表达式），越界和负下标编译期定位拒绝，变量下标明确报「元组下标必须是编译期常量（当前只支持常量索引）」；支持读/写/复合赋值/`++`/`--`/`out`/`ref` 实参与 `&t[0]`，嵌套 `t[0][1]`，`length(t)` 折成 `int` 常量（可用于常量初值，不求值操作数）。元组解构 `var (a, b, ...) = expr;` 在 Sema 展开为透明块（RHS 先求值一次存入合成临时量，再逐字段按值复制初始化当前作用域变量；支持函数返回元组、嵌套聚合元素、块内遮蔽；数量不匹配、重复变量、非元组 RHS、static 解构带定位诊断）。元组不支持 `==`/`!=`，三元表达式不支持聚合值（同结构体）。
- Option/Result API：构造入口 `some(v)`（按 `v` 推断）、`none[T]()`、`ok[T, E](v)`、`err[T, E](e)`，或显式 `Option[T]::Some(v)`、`Option[T]::None`、`Result[T, E]::Ok(v)`、`Result[T, E]::Err(e)`（别名同样支持 `Alias::Variant`）；`some`/`none`/`ok`/`err` 仅在无同名用户函数时作为内建构造入口，`ok`/`err` 需要显式类型实参。判定 `isSome()/isNone()/isOk()/isErr()`；安全取值 `unwrapOr(default)`、`unwrapErrOr(default)`；可失败取值 `unwrap()` 对 Option None 使用失败值 `code = 5`、对 Result Err 使用 `code = 6`，`unwrapErr()` 对 Result Ok 使用 `code = 7`。失败取值只走既有 `try`/`catch (fail e)`/`@Fails`/未接住终止链（`r0 = -code`），需要 `#VERSION 2`；判定和安全取值在版本 1 也可用；未初始化 Result 两个判定均为假，未初始化 Option 视为 None。

## 复数 complex[T]、定点 fixed[F] 与向量 vector[T, N]

三者在编译器/语言层实现为内联值类型（无堆分配、无 GC、无对象头），默认 ZCP3/ZBIN 完整支持。实现新增 `sema/CheckerComplex.cpp`（构造、方法、compound 重写与 complex 助手生成）、`zcp3/Zcp3Fixed.cpp`（64 位定点运行时助手与转换）、`zcp3/Zcp3Vector.cpp`（向量构造/下标/运算与 `vector` 块指令路径）。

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
- 构造/访问：`vector[T, N](e0, ..., eN-1)` 逐 lane 构造，或 `vector[T, N](scalar)` 广播单标量（实参数量必须是 N 或 1，分量按标量转换规则转成 T）；`v[i]` 读/写/复合赋值/`++/--`/`out`/`ref`/`&v[0]`，支持 `span[T](&v[0], N)` 与 `T*` 指针；`length(v)` 在 Sema 折成 `int` 常量 N；负索引或 `i >= N` 是失败值 `code = 1`（try/@Fails 接住，未接住沿用失败链停机 `r0 = -1`）。按值复制、传参/返回、普通结构体字段、定长数组、堆 array/list/map 值、tuple/Option、泛型、别名、namespace/using、fn/closure/接口聚合签名；类字段、union/@Packed 字段、static、const、span 元素、set/map 键、整值取址、`vector[T,N]*`、`(vector[T,N])` 转换、vector 条件/三元、for-in 与向量 new 定位拒绝。
- 运算：同 T,N 元素级 `+ - * /`（数值元素；char/boolean 拒绝）、整数元素位运算 `& | ^ ~`、一元 `+/-`、复合赋值 `+= -= *= /=`、`== !=` 返回 `boolean`（全部 lane 相等为真；含 NaN lane 的浮点向量相等为假、不等为真）；关系比较、`%`、移位、逻辑运算、与标量或不同 T/N 混算定位拒绝。
- 后端/SIMD：默认 ZCP3/ZBIN 完整支持；`vector[int, N]`/`vector[uint, N]` 的二元 add/sub/mul/xor 生成既有已登记 ZCP3 `vector` 块指令（I=0/1/2/3，64 位描述符 `{base, N}`，目标用独立临时块与源完全分离，奇数 N 的尾部补齐清零；结果按 32 位补码回绕）；其余类型/运算按元素标量展开为现有指令序列。回归见 `Toolchain/obr-vector.test.mjs` 与矩阵 `vector_values`。

## 出参 out / ref

`deRfun stat(string path, out long kind, out long size): long`、`deRfun bump(ref long total, long by): void`：`out` / `ref` 是形参修饰词，`out` = 只写（调用前不必初始化）、`ref` = 读写（实参调用前必须已初始化）。**ABI 逐位等于 `long*` + `&x`**（一个地址字槽，与存量 `T*` 参数同槽互调，`&x` 交 `T*` 形参、`*p` 当 out/ref 实参都走同一槽），不进任务结构、零新指令、ABI 只加法。多返回值 = 多个 `out`（状态返回 + 结果出参），不引入元组返回。出参类型可以是多层指针（`out Node*` 指向调用方 `Node*` 变量，`out int**`/`ref int**` 直接操作调用方 `int**` 变量，`**pp` 也可作 `ref int` 实参）；只要类型逐层一致且是可赋值左值。

- `out span[byte]` 已启用（M-B 决定 3 的出参形态）：一个地址字指向调用方两字切片，被调方整值写回；`ref span[byte]` 还可按元素读写。

## 函数指针 fn(...)

`fn(long, long): long`、`deRfun apply(fn(long, long): long f, long a, long b): long`、`@Fails fn(long): long`：
`fn` 是关键字，`fn(参数表): 返回` 是函数指针类型（`@Fails` 前缀是可失败形）。值 = **裸 64 位代码地址**：
链接时保留符号重定位，装载后为字节地址；没有对象头、没有闭包上下文、不分配。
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
  聚合名和 span 元素类型逐字匹配。
- 语义（`sema/CheckerFn.cpp`）：`&函数名` 在可见集里找唯一同名函数（同名重载取址拒绝），
  导入函数与指令函数拒绝；标 `Function::addressed` 防内联并强制输出函数体。`@Callfun` 与
  private 的边界同直接调用（取地址等于拿到调用能力）。
## 闭包 closure / lambda / 绑定方法

```text
var[closure(long, long): long] add = lambda(long x, long y): long { return x + y; };
@Fails closure(long): long risky = @Fails lambda(long x): long { throw fail.of(1L); };
closure(long): long bound = &counter.add;
```

- **类型与版本**：`closure(参数表): 返回` 是两字值类型（`closure` 进关键字表），返回可写 `void`，可带 `@Fails`；参数可带 `out`/`ref`，可嵌套闭包。需要 `#VERSION 2`，且只在 ZCP3/ZBIN 后端支持。旧 `fn(...)` 继续是单字裸代码地址 ABI，`fn` 与 `closure` 不互转。
- **表示与调用 ABI**：`sizeof(closure(...))` = 128 位、`alignof` = 64 位；值块 16 字节：字 0 = 代码入口（合成函数符号地址，ZCP3 `address` 重定位），字 1 = 堆上环境指针。按值赋值/传参/返回/结构体字段/`array`/`list` 元素/`map` 值都按两字拷贝；调用时环境指针作为隐藏第一字参数（参数区 `r1` 之后），聚合返回仍把隐藏目的槽放最前，调用后用 `entry != 0` 判空，空闭包（未初始化或 `null`）产生失败值 `code = 4` 走既有 `try`/`@Fails`/未接住链。`@Fails closure` 可接收不可失败 lambda（加宽），反向编译拒绝「可失败 fn 不能赋给不可失败 fn（失败性不能收窄）」。
- **捕获语义**：lambda 隐式按值捕获函数体（含嵌套 lambda 体）引用到的外层局部变量、形参和 `this`（类方法里未限定字段按 `this` 捕获），在创建点求值并复制到 `__zcp3_alloc` 堆环境（无 GC，只增长）；之后外层改写不影响闭包。每次调用把环境里的捕获读进本帧槽，调用内修改只在该次调用内可见，不回写外层变量也不持久化到下次调用；捕获对象/字符串/集合/`fn`/嵌套闭包复制引用本身，捕获结构体/union/`span`/闭包按值复制。不能捕获 `out` 形参；跨帧逃逸的裸指针生命周期由用户负责。
- **绑定方法**：`&对象.方法` 生成 `closure(方法显式参数): 返回`（保留方法失败性），环境保存对象引用；调用经类静态/虚派发或接口派发，修改对象字段回写原对象。方法名在同类型/类链重载多于一个时拒绝；找不到报「没有方法」。类/接口方法可带闭包参数和返回。
- **位置与限制**：闭包可作局部变量、形参、返回值、结构体字段、`array`/`list` 元素、`map` 值；不能作类字段（类字段一字槽）、`static` 局部、三元结果、集合键、`packed`/`union` 成员；只能和 `null` 比较（`== null`/`!= null`，闭包之间比较拒绝），不能用 `!`。泛型实例会展平并替换闭包签名与 lambda 体；lambda 体不能写 `await`（「await 只能写在 async 函数里」），async 函数可 `await` 闭包调用。跨映像（导出/导入签名、动态库、`.zdll` 边界）拒绝闭包值。
- **实现**：`CheckerClosure.cpp` 在 Sema 检查点把 lambda 捕获后合成 `__obr_closure_N` 函数（隐藏环境参 + 捕获帧槽，`Function::isClosure`），`Zcp3Expr.cpp` 的 `compileLambda`/`compileClosureCall` 建堆环境、发入口符号地址并以两字 ABI 调用；调试侧车保留合成函数名与源文件行号。回归 `tests/closures.obr`、`Toolchain/obr-closure.test.mjs`。

## packed 结构体与 union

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
## volatile 与原子访问（M-D/M-E）

`volatile T*` 是指向 volatile 的指针（点类型只接受单字标量），经 `*p` 的每次读写都是 volatile 访问。
多层 `volatile T**`/`volatile T***` 采用链式 volatile：沿解引用链的每一层（含中间指针槽和最终 `T`）
读写都按 volatile 面发射（保守，不静默丢 volatile）；`volatile` 与普通指针（含多层）隐式互转仍拒绝。
Ast 类型记录（Expr/Stmt/Param/Field/ConstDecl/Function.ret 等）带 `ptrDepth` 与 `volatilePointee` 位；
`parseType` 收 `volatile T*`/`volatile T**`（`volatileQualifier` 前瞻识别，叫 volatile 的类型/变量仍可用）；
转换规则：volatile↔普通指针隐式互转拒绝（赋值/初值/实参/返回），同点同层类型显式转换（`(volatile long*)p`、
`(volatile long**)vpp`、`(long*)vp`）才放行，涉及 volatile 的转换只在同点同层类型之间放行（无关指针互转拒绝）。

ZCP3 的 `cas`、`fetchadd` 和 `fence` 使用处理器指令。原子地址须按 8 字节对齐，内存序须为 `MemoryOrder` 的枚举常量。volatile 读写不可合并。`__zap__` 内联指令遵循 ZCP3 的规范操作数格式，见 [指令登记表](../../Documents/Protocol/PhysicalHardware/Cpu/InstructionRegistry.md)。

## 模块系统

### 包目录与模块名

模块名仍是 `import` 写下的点分名，例如 `obr.fs.file`、`obr.a.b`。`import 名字` 在每一处搜索目录里按这个顺序找头文件：

1. 各输入 `.obr` 所在目录、每个 `-I` 目录、编译器旁的 `lib/`（及上一级 `lib/`）里的平铺 `名字.mr`；
2. 同一批目录里的点映射路径。点换成目录分隔符：`import obr.fs.file` 找 `obr/fs/file.mr`，`import obr.a.b` 找 `obr/a/b.mr`，`import pkg.greeting` 找 `pkg/greeting.mr`。

平铺与目录头同时存在会报告歧义。动态导入以模块名和符号名绑定；部署时应提供被导入的全部库。

### 星号导入

`import obr.a.*;` 等于把 `obr.a` 下一层的全部直接子模块各写一次 `import`，按模块名排序。只取搜索路径里 `obr/a/` 目录中的 `*.mr`，模块名是 `obr.a` 加上文件主名。子目录里的更深头文件留在原处，不进入这次 import。这一层没有 `*.mr` 时报「星号导入没有子模块」。源码库的函数体仍按现有清单并进链接。动态库仍是 `#DYN` 导入，函数体不链进程序。

星号只写在模块名末尾。`import obr.*.b;` 报「星号不能出现在模块名中间」。`import *;` 报「不能写成 import *;」。同一个子模块被点名 `import` 和星号各带一次时，只算一次。

正例是 `examples/lib-form/use-num.obr` 的 `import obr.text.num;`，以及 `examples/lib-form/use-stat.obr` 的 `import obr.stat.*;`。星号只展开 `lib/obr/stat/` 里的直接头文件。同目录 `obr/stat/nest/` 里的头不进入这次 import。

### `.mr` 的 import 与转发声明

`.mr` 可以 `import` 其它头。加载按队列做，每个源文件的 import 展开成传递闭包：`pkg.constpack.mr` 里 `import pkg.base` 后，导入 `pkg.constpack` 的源文件同时拿到 `pkg.base` 的声明。头文件常量按依赖后序求值（被 import 的头先于导入者），「头文件常量先于源文件常量」的既有规则不变。循环 import 由已装载集合截断。`.mr` 里的 `deRfun 名字(参数): 返回;` 是转发声明（函数头），`.obr` 里同签名的 `deRfun` 就是它的实现；没有实现的 public 函数头在 `#DYN` 程序里变成导入符号（现状）。`.mr` 不能声明 `class` / `interface`（明确报错，不再静默丢弃）。

### 顶层 public / private

`public` / `private` 从类/结构体成员扩到顶层声明：自由函数、常量、`struct` / `union` / `enum` / `class` / `interface`。写在声明前，**缺省 public**（存量源码零改动）。语义是**模块可见性**：

- 模块身份：`.mr` 的模块名是 import 名；实现文件与它同目录且同名（平铺 `foo.obr` + `foo.mr`，或包 `pkg/foo.obr` + `pkg/foo.mr` 且 import 名为 `pkg.foo`）时，源文件的模块名取头文件名；其它 `.obr` 用去掉扩展名的文件名。
- `.mr` 的 `private` 函数不进入导入方的可见集（调用报「没有函数」），也不生成跨 `.zdll` 的导入符号——private 函数体必须和调用方在同一编译单元。同签名实现随函数头标 private（不能 `export`）。
- `.mr` 的 `private` 类型/常量仍在单元类型表里（布局需要），但导入方在类型解析/常量求值时按模块身份拒绝：「访问私有类型」「访问私有常量」。
- `.obr` 里的 `private` 类型/常量/函数只在本文件（本模块）可用；别的源文件按同一检查拒绝。
- 类成员 `private` 仍按类身份检查（同类方法、`@Friend` 授权类、成员级 `@Friend`）。M-J 起**自由函数获得模块身份**：同模块的自由函数可以访问本模块类型的 private 成员（`vis-freefunc.obr`；Plan 2 的 `bad-vis-freefunc` 反例转正）。别的模块的类方法和自由函数仍要授权。
- `private` 函数不能 `export`（「private 函数不能 export」）。`.mr` 里 `private` 函数头没有函数体时不会生成导入符号。

### 链接符号

`src/support/Lowering.cpp` 将限定名中的 `::` 转为 `_`。同名重载使用参数类型后缀，包括 `out` / `ref`、指针指向和层数。`#LINK` 可按文件名收窄调用范围；模块可见性规则依然有效。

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

版本/ABI/依赖元数据：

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
- `obrc -shared` 和 `obrld -shared` 写出 `<库>.obrmeta`，包含模块名、版本和 ABI。完整编译解析 `zdll` 声明时，如旁边存在 `.obrmeta`，则校验其模块名、版本和 ABI；路径本身不会让编译器加载库。
- `registry` 和 `url` 不是清单字段。正反例见 `tests/p15c-module.cmake`。
