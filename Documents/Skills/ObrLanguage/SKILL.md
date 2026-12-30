---
name: obr-language
description: >-
  维护 ZerOS Obr 方言的语法规则。改 Compiler/ObrCompiler 的词法、语法、语义或可接受的语言表面时必须同步本技能；编写或审查 .obr、.mr、类、继承、for、async、import、@Callfun、array、list、set、map 时也要先读本技能。标准库模块见 obr-library，本技能不罗列库函数。Objective-R 原仓库只作背景，冲突时以本技能和 Compiler/ObrCompiler 为准。
---

# Obr 语法

本技能是这份仓库里 Obr 的语法规则。实现在 `Compiler/ObrCompiler`。`Compiler/ObrCompiler/README.md` 给人读，必须和本技能同一版。标准库每个模块提供什么在 `Documents/Skills/ObrLibrary/SKILL.md`。

Objective-R 原仓库太远，不作为本方言的权威。那里的草案和本技能冲突时，改这里的编译器与本技能，不要把草案抄进来。

## 改语法时

语言表面一变，同一次修改里做完这三步：

1. 改 `Compiler/ObrCompiler` 里对应的词法、语法或语义。
2. 改本技能，写清现在接受什么、拒绝什么、运行时实际做什么。
3. 改 `Compiler/ObrCompiler/README.md` 的「这一版接受」或「还没有」，使两处说法一致。

不要只改编译器。不要只改技能。新增行为要用 `Compiler/ObrCompiler` 下的 `obrc` 编一个例子；会改变运行结果时，把编出的 `.zap` 送进沙盒跑完，并核对 `r0`。

`import` 只决定编译期能不能看见某个名字。它不是权限。CPU 不读源文件里的 `import`。

## `.zlo` / `obrld`

- 默认 `obrc`/`obrld`/`obrar` 走 ZCP3/ZBIN（见「产出」与 README「ZCP3/ZBIN 目标」）：`-c` 写 ZBIN kind=4 对象，归档写 kind=5；旧 `ZLO1`/`ZLA1` 对象模型只在 `--legacy` 下使用，默认 `obrld` 拒绝旧 `ZLO1`/`ZLA1` 输入。
- `--legacy` 下 `obrc --legacy -c foo.obr -I 目录 -o foo.zlo` 只生成 `ZLO1` 可链接对象，不写最终映像；一次只接受一个主 `.obr`。旧链路对象携带源文件和头文件正文，供链接器重建完整程序；默认 ZBIN 对象按符号和重定位链接，不走源码重建。
- 旧链路 `-c` 可带 `-slot`/`-pie`/`-shared`/`-flat` 让对象 CODE 直接按最终布局生成，还接受 `-const-base`/`-static-base`，拒绝 `-zap`；默认 ZBIN 的 `-c` 只把 `-slot`/`-pie`/`-flat` 当兼容占位且不改变映像字节，拒绝 `-shared`、`-const-base`/`-static-base`、`-S`/`--source-object` 和 `-zap`。
- `.zlo` 不是源码，不参与 `import`；`.zlo` 也不替代 `.zdll` / `.zo` 的现有模型。分离编译的跨文件调用仍由 `.mr` 或 `#LINK` 声明约束。
- `obrld` 默认只接受 ZBIN `kind=4` 对象与 `kind=5` 归档；`--legacy` 接受任意数量 `.zlo` 和 `.zla`（`obrar r` 生成）。未解析符号、重复强符号、格式/ABI 不兼容都会明确报错。
- `--dynamic` 允许全部未解析导入，`--dynamic-module 名字` 只允许指定模块；`.zdll` 的动态导入模型保持不变。
- `-debug` 在输出对象旁写 `<对象>.debug`（例如 `foo.zlo.debug`）；链接时 `-debug` 写最终 `.debug`（ZBIN 是 `obr-zbin-debug 1` JSON 侧车，旧链路是 `obr-debug 1` 文本）。两者都不改变二进制字节。
- 整程序直接编译不需要先产出这些中间物；`.zlo`、`.zla` 和 `.cache/` 都是显式 opt-in 的中间产物，不提交。

## 现在接受

数值复合赋值 `+=`、`-=`、`*=`、`/=`、`%=` 对字段、数组和列表元素以及解引用都执行读、运算、写回。左侧对象和下标只求值一次，在右侧求值前读取旧值。列表在右侧扩容后按原对象和下标重新定位，紧密布局字段按实际位宽写回。`map` 下标仍只支持 `=`；ZCP3 的 `span` 下标支持复合赋值/`++`/`--`（legacy 的 `span` 下标复合赋值仍拒绝）。回归见 `examples/compound-field.obr`、`examples/compound-location.obr` 和 `Toolchain/Build/CheckCompound.mjs`。

`string + char`、`char + string` 和 `char + char` 都按原顺序拼接，结果是字符串。装箱保留另一侧的值；U+0000 也计一个标量。回归见 `examples/string-char-concat.obr`。

语言版本有 `1` 和 `2`。`obrc -version 1` 或 `-version 2` 指定这次编译接受的最高语言版本，缺省是 `2`，也是当前编译器的最高版本。源文件里的 `#VERSION` 必须小于或等于这个数；没写 `#VERSION` 的源文件按这次的 `-version` 编译，所以现在一份没写版本的文件就是版本 2。支持版本 2 的编译器同时接受 `#VERSION 1`：单独一份版本 1 的源文件在 `-version 2` 下仍按版本 1 编。`#VERSION 2` 启用对象头、`interface`、`implements`、函数指针 `fn(...)` 和闭包类型 `closure(...)`（闭包只在 ZCP3/ZBIN 后端）；同一个编译单元不能混用 1 和 2。版本 1 的类保持字段从偏移 0 开始，版本 2 的类在偏移 0 放 64 位对象头，字段从 64 位开始。这是对象 ABI 1 和 ABI 2 的分界：旧二进制继续按 ABI 1 运行；重编到 ABI 2 后字段偏移整体后移 64 位，不能把两边的原始对象内存直接互换。接口和 `implements` 只能使用 ABI 2。`#LINK` 用 `/` 或 `/文件名.obr` 限制跨文件调用，按调用方的文件名匹配，行尾的回车不参与匹配。

注释是 `//` 到行尾，以及 `/* */`。字符串里的 `/` 不是注释。块注释没结束则失败。

顶层是 `import 模块名;`、`namespace 名 { ... }`、`using ...;`、`interface`、`class`、`struct`、`union`、`enum`、`const`、`deRfun`（声明/函数前可写 `public` / `private`，缺省 public；`namespace`/`using` 前不能写可见性）。`namespace` 也可在 `.mr` 顶层声明、嵌套和重复打开；`using` 只写在文件顶层或 namespace 块顶层，见「namespace 与 using」。`interface 名字 { deRfun 方法(参数): 返回; ... }` 只声明方法；`class 名字 : 基类 implements 接口1, 接口2 { ... }` 用 `implements` 声明接口，类必须实现全部接口方法，签名要一致。接口本身是 64 位引用，不能再写 `*`；实现接口的类必须写 `#VERSION 2`。模块名可以是 `gpu`，也可以是 `obr.fs.file` 这种点分名。用户写的 `import` 不带 `.mr`。查找顺序是各输入 `.obr` 的目录、每个 `-I` 目录，然后是编译器旁的 `lib/`（以及上一级的 `lib/`）。每个目录里先找平铺 `名字.mr`，名字里有点再按点换成目录分隔符（`obr.fs.file` → `obr/fs/file.mr`，`pkg.greeting` → `pkg/greeting.mr`）。官方库是第二层：`Compiler/ObrCompiler/lib/obr/` 下面是组目录，根上没有模块文件。组是 `abi`、`audit`、`draw`、`env`、`fs`、`mem`、`proc`、`protocol`、`stat`、`sync`、`sys`、`term`、`text`、`time`。模块名是 `obr.<组>.<模块>`。头文件是 `lib/obr/<组>/<模块>.mr`，函数体在旁边的同名 `.obr`。`import obr.fs.file;` 找到 `lib/obr/fs/file.mr`。平铺文件和点映射同时存在，或不同目录各有一份不同的头，编译失败「模块名对应了两个头文件」。`import lib.a` 在没有平铺 `lib.a.mr` 时解析 `lib/a.mr`。`import obr.sys` 解析搜索路径上的平铺 `obr.sys.mr`。`sys` 组的模块要写成 `obr.sys.<模块>`。`import obr.<组>.*;` 只装该组目录里的直接子模块，不进入子目录，见「模块与包」。各模块提供什么见 `Documents/Skills/ObrLibrary/SKILL.md`，本技能不罗列库函数。模块名里的 `..`、空段和路径分隔符拒绝。头文件旁边的同名 `.manifest` 只读，见「模块解析与只读清单」。这一片不把用户目录里的 `obr.*` 一律拒绝，因为 `obr.sys.mr` 就在用户程序旁边；包注册表还不做。`.mr` 只放函数头、`namespace`、`using`/`using namespace`、`struct`、`union`、`enum`、`const`（`struct` 前可以写 `@Packed`），以及 `import` 其它头（声明按传递闭包复用，依赖头的常量先求值）；`.mr` 不能声明 `class` / `interface`。`.mr` 里的单名 `using` / `using namespace` 仅对头文件自己的声明生效，不泄漏/重导出给导入方；`.mr` 里的类型别名 `using X = Type;` 则随头文件导出给导入方（可按全限定名或导入方自己的 `using` 使用），`.obr` 里的类型别名只在声明文件内可见、不跨源文件泄漏；namespace 声明导入后可按全限定名或导入方自己的 `using` 使用，实现 `.obr` 的 namespace 声明按既有签名规则与头匹配。头文件常量先于源文件常量求值；求值头文件常量时，另一个模块尚未轮到的头文件常量可按需先折（见「跨模块常量求值」）。源文件常量可以引用导入的头文件常量，头文件常量不能反过来引用源文件常量。某文件写了 `import` 时，和头文件签名相同的 `deRfun` 就是该声明的实现，重复签名会失败。对不上任何函数头的 `deRfun` 仍是本文件自己的函数，所以程序可以 `import obr.math` 再写自己的 `main`。没有 `import` 的文件可以单独编译，函数只在该文件内可见。头文件里的结构体、枚举和常量，导入后和本文件声明的类型/常量放在同一张表里，名字不能重复。

`const 类型 名字 = 初值;` 是编译期常量。当前支持 `byte`、`short`、`int`、`long`、`ushort`、`uint`、`ulong`、`float`、`double`、`boolean`、`char`、`string`、结构体和类。初值可以是字面量、枚举值、已定义常量、一元 `+` / `-` / `~` / `!`、二元算术/比较/逻辑/位运算/移位、三元表达式、标量显式转换、`sizeof` / `offsetof` / `alignof` 编译期内建，或结构体聚合字面量 `Pair { a = 1, b = 2 }`。常量在 Sema 阶段替换成值，不分配运行时槽，不能取地址、不能赋值；文件级常量在当前编译单元内可见，`.mr` 里的 `const` 会随 `import` 进入编译单元。`const string` 只接受字符串字面量或已定义字符串常量，内容进入单元级只读字符串表；程序启动时写到堆起点前的静态区，并把堆指针移到表后。`const 结构体` / `const 类` 的聚合字面量按字段名匹配，字段必须齐全、类型一致；常量结构体的字段可写常量表达式（标量、字符串、枚举、`null` 等），但暂不支持嵌套结构体字段；`@Packed` 结构体和 union 不能使用常量聚合字面量；类引用字段可指向 `null` 或兼容的 `const` 类常量（类对象可嵌套引用）。类常量静态分配对象，字段按类布局写入；`#VERSION 2` 类会写对象头 class ID，接口派发可用；聚合字面量不调用构造函数。动态库暂不支持 `const string`、`const 结构体` 和 `const 类`。常量字符串可以用 `+` 拼接字符串字面量、已定义字符串常量和 `char`。整数常量初始化按声明类型检查范围，溢出报错；需要截断时写显式转换，例如 `const byte B = (byte)300;`。

`import obr.sys.os;` 之后可以调用 `obr::os` 的 `schedule`、`slice`、`pass`、`take`、`svc`、`bound`、`gate`、`release`、`yield`、`dwell`、`mmap`、`munmap`、`core`、`install`、`admit`、`hertz`、`capture`、`restore`、`attach`。这些函数没有函数体，调用处各变成一条同名 ZAP。`dwell` 按寄存器里的毫秒等待，必须是 `0` 至 `1000`，等待时核心保持执行中。`mmap(long port, long handle, long length): long` 发出 `mmap`，把扩展口上的句柄按 4096 八位组的页映射进线性位元，返回起始位地址。`munmap(long address, long length): void` 卸下同一次映射。客核心调用这两条会失败。`capture` 把已停止核心抄进该实现声明的槽，编号 `0` 至 `SlotCount - 1`，连同这颗核心上别人读不到的已写入八位组，以及导出和还没接上的导入。协议把 `SlotCount` 定在 `1` 至 `256`，官方标定是 `256`。`restore` 从槽放回并按原地址换上这些八位组，放回后仍停止。没有这种私有写入时集合是空的。`install` 与 `release` 成功会清掉目标上的这份写入。`admit(long core, long address, long length): void` 让另一颗已停止的核心进入兼容任务。`address` 是 32 个八位组描述符的线性位地址，`length` 必须是 32。客核心调用会失败。`attach` 把动态库接到另一颗已停止核心的指令末尾，返回第一个导出的指令编号。`take` 和 `inbox` 一样，把取到的整数写进指针。`obrc -slot N`（旧链路布局）把编译器自己的栈、帧、静态区和堆加上 `N × 268435456`，`N` 是 `0` 至 `15`，普通立即数不随槽位移改动。`N` 为 0 时地址和以前相同；默认 ZBIN 后端接受 `-slot 0..15` 作为兼容占位但不应用槽位移，`-slot 16+` 仍拒绝。`memory::repeat(long to, long value, long count): long` 收成 `repeat`，把值的低 8 位写 `count` 次。`memory::span(long address, long count, long low, long high): long` 收成 `span`，数连续落在闭区间里的八位组。个数为 0 返回 0，非法个数或区间返回 -22。`memory::scan(long address, long count, long mode, long state): long` 收成 `scan`，按 `mode` 扫一段八位组：0 数行、1 数词、2 数最长行、3 数 UTF-8 标量、4 数不可打印八位组、5 数指定八位组；`state` 和返回值的打包方式见 `ZerOS-PRO/Hardware/Memory/memory.mr`。个数为 0 返回 0，非法个数或模式返回 -22；默认 ZCP3/ZBIN 后端由助手展开，模式范围扩到 0..7（mode 6/7 的扩展语义见 README「ZCP3/ZBIN 目标」），`--legacy` 直接收成 `scan` 指令时只接受 0..5。`memory::scanv(long address, long count, long state, long needle): long` 收成 `scanv`，用 `memory.mr` 的 12 字状态一次统计行、词、最长行、UTF-8 标量、不可打印八位组和 needle 命中；成功返回 0，非法 UTF-8 返回 -22，计数越界返回 -75，失败不改状态。`memory::compare(long left, long right, long count): long` 收成 `compare`，按无符号八位组字典序返回 -1、0、1；`count` 为 0 返回 0，为负或大于 268435456 返回 -22，不读存储，地址未按 8 位对齐时停机。`memory::sum16(long address, long count, long seed): long` 收成 `sum16 r0, r1, r2, r3`，按 RFC1071 单补码 16 位累加器把 `address` 起的 `count` 个八位组（按大端 16 位字，末尾奇数字节作为高八位）加到无符号 64 位 `seed`（全部 16 位字与进位回卷折叠），返回 0..65535；`count` 为 0 返回 `fold16(seed)`，为负或大于 268435456 返回 -22，不读存储，地址未按 8 位对齐或越界时停机。客程序调用这些声明，或在 `__zap__` 里写这些指令，都能发出。

文件开头的 `#DYN` 不带参数，可以和 `#LINK` 谁先谁后。写了它的文件，`import` 的头文件里那些没有函数体、也不是指令的声明会变成导入：调用处仍是 `call`，先跳到一条 `halt`。`attach` 再把这条调用改到库里符号相同的导出。没写 `#DYN` 时，这种声明不会变成可调用的函数。导入不会在调用处展开。

`obrc -shared` 编动态库。至少要有一个 `export deRfun`；旧链路还不能有 `main`、必须 `-slot 0`，二进制后缀是 `.zdll`，`-o` 不以 `.zdll` 结尾时在去掉 `.zap` 之后的路径后面补上（默认 ZBIN 按 `-o` 原路径写 kind=2，不自动补后缀，`-slot 0` 等旧布局限制不生效）。只输出这些导出和它们需要的函数。库里的数据地址由显式地址标记与 `load`/`store` 地址语义记成数据重定位，跳转记成代码重定位；普通整数常量不按数值大小被重定位。动态库不能用 `install` 换掉整段程序。`loadlib` 只按调用者给出的路径装入，不看后缀。导入项依次是符号名、模块名和指令编号。符号名是函数名，其中的 `::` 写成 `_`。模块名就是 `import` 的名字。操作系统在 `#DYN` 程序进入 `main` 之前，把每个模块装成 `/lib/模块名.zdll`，同一个模块只装一次。`attach` 按符号名对上库里的导出。

`obrc -pie` 编可重定位的可执行程序。旧链路必须 `-slot 0`，不能和 `-shared` 一起写；默认 ZBIN 接受 `-pie` 作为兼容占位，不改变映像字节（见 README「ZCP3/ZBIN 目标」）。数据地址由生成器的显式 `place.addr` 标记及 `load`/`store` 的地址语义记成数据重定位，跳转仍是指令编号，不再另记代码重定位。普通整数立即数（含大常量和近 64 位上限常量）不按数值区间参与重定位。`install` 换上整段时，数据加数加上目标核心相对 0 号的窗口位移，代码加数就是新编号。版本 1 的程序仍按 `-slot` 把地址写死。

`import obr.draw.font;` 由编译器在调用处展开，不生成 `call`，也不编动态库，调用方不写 `#DYN`。`obr.sys.math` 是源码库：同签名函数体已经在 `lib/obr/sys/math.obr`，不再收成内建库展开，和程序一起编译，调用方不写 `#DYN`。这两个模块提供什么见 `Documents/Skills/ObrLibrary/SKILL.md`。同签名函数体已经在时，math 用这份函数体；其余库函数不能再写函数体。用户写的同名 `deRfun` 也按参数类型或个数区分。实参完全一致的那一份优先；没有完全一致时，只有一个可以加宽的候选才选用，多个就编译失败。返回类型不参与选择。接口方法同样按参数区分。`export` 和 `.zdll` 里同名多于一份时，符号在名字后面接 `__` 和参数类型，单独一份仍用原来的符号。


`length(字符串)` 是 Unicode 标量个数，不是 UTF-8 字节数。字面量和字符字面量按源文件的 UTF-8 解开，一个码点一个单位；不合法的 UTF-8 在编译时失败。堆上先是 64 位个数，从 +64 位起每个标量小端占 32 位，相邻隔 32 位。`字符串[下标]` 读出的 `char` 就是这个标量。`字符串.sub(起始, 个数)` 返回一份新字符串，内容是从起始下标起的个数个标量；个数为 0 得到空串对象，不是空引用。起始为负、个数为负、或起始加个数越过长度，和下标越界同一条路：版本 2 被 `try` 或 `@Fails` 接住时是失败值 code 1，没接住就停机且 `rax` 为 -1；版本 1 越界停机。空引用做下标、for-in 或 `sub` 都是运行时停机。这一段用已有的 `move` 一次搬走，不拆成让出的小块。正例是 `examples/string-span.obr`；没接住的越界见 `examples/string-sub-halt.obr`。`obr::text::from` 没有函数体，编译器按这份布局把 `array[long]` 的前若干个码点收成一份字符串；个数为 0 得到空字符串，个数或标量不合法时停机。


`namespace 名 { ... }` 与 `::` 用来写成 `gpu::glyph` 这种限定名。带 `::` 的函数可以 `export`。标号和链接目录里的符号把 `::` 写成 `_`。

## namespace 与 using（前端名称解析）

- 语法：`.obr` 与 `.mr` 顶层都可写 `namespace 名 { ... }`，可嵌套、可重复打开；块内允许现有顶层声明（函数，含泛型、`@Fails`、`async`、`closure`/lambda；`class`、`interface`、`struct`、`union`、`enum`、`const` 等；`.mr` 仍只收函数头/struct/union/enum/const）。函数体/普通块/类/结构体等内部不能再写 `namespace`；`namespace` 前不能写可见性；`import` 只允许文件顶层，不能进 namespace。`using` 是关键字，只能写在文件顶层或 namespace 块顶层（前不能写可见性），支持 `using app::math::add;`（单名：函数重载组、`class`/`interface`/`struct`/`union`/`enum` 类型、`const`、枚举值如 `using app::Color::Red;`）、`using namespace app::math;`，以及类型别名 `using Alias = Type;`（名字不能带命名空间限定；目标可为内置类型、结构体/枚举/类/接口、集合/`span`/函数指针/闭包、带 `const`/`volatile` 的指针、限定名或另一个别名，支持链；细则见「类型别名」）。不支持 `public using`、块内 `using`；泛型类型别名 `using A[T] = ...;` 明确拒绝（后续）。
- 查找顺序固定，不依赖文件/import/声明遍历顺序：局部变量/参数/类型参数（类方法里的字段仍按原规则优先） > 当前及外层 namespace 的显式声明（内到外，文件根的本文件声明算显式） > 本文件词法链上的单名 `using`（内层作用域优先） > 本文件词法链上的 `using namespace` 候选（多个目标合并后按重载/歧义判定） > 全局/导入声明（文件根的头文件声明）。类型位置（含集合/泛型/`new`/cast/`sizeof`/`offsetof`/`alignof`/枚举值）与表达式位置共用同一解析。
- `using` 只是编译期名称解析，不产生运行时开销，不改变被引入实体的全限定名/符号/mangle/ABI；只对所在文件的所在 namespace 生效，不从 `.mr` 泄漏/重导出。显式声明按上述优先级遮蔽 `using namespace` 候选。同文件同作用域同一短名用 `using` 指向不同目标报 `using 冲突`（列出候选）；完全相同的 `using` 重复书写幂等。未知命名空间、目标不是命名空间、命名空间无此成员、引入类/接口成员、跨模块引入 private 声明都在 `using` 行报 `文件:行:`。同一优先级多个不同目标无法唯一确定时报 `有歧义：候选 a::X、b::X`（候选按全限定名排序，覆盖类型、常量、调用、取函数地址）。
- 前端能力默认 ZCP3/ZBIN 与 `--legacy` 都工作；`closure`/lambda/绑定方法仍只在 ZCP3/ZBIN 支持，legacy 明确定位拒绝。类型别名同样在前端展开（`combine` 前替换为真实目标类型，不改 ABI/mangle/符号），诊断见「类型别名」。回归见 `Toolchain/obr-namespace-using.test.mjs` 和矩阵 `namespace_using_lookup`。

### 无符号整数族（ushort / uint / ulong）

- 类型：`ushort`（16 位）、`uint`（32 位）、`ulong`（64 位）；`usize` 与 `ulong`、`isize` 与 `long` 分别是同一个类型（同类型/同重载/同 mangle/同字面量口径，不另建独立种类；`sizeof(usize)=sizeof(ulong)`，`alignof(isize)=alignof(long)=64`）。不提供 `u8`/`u16`/`u32`/`u64` 固定宽度别名。`byte` 仍是独立的 8 位类型，不与其它数值隐式混用。
- 字面量：后缀大小写不敏感。`U` → `uint`（超出 32 位在词法阶段报 `line N: U 字面量超出 uint 范围`）；`L` → 有符号 `long`（超出 63 位正数报 `L 字面量超出 long 范围`）；`UL`/`LU`/`ULL` → `ulong`（完整 64 位，含 `18446744073709551615UL`）；任何字面量超过 64 位无符号上限报 `line N: 整数字面量超出 64 位范围`。无后缀整数按值落 `int`（`<= 2147483647`）/`long`（`<= 9223372036854775807`）/`ulong`（更大），`0x` 十六进制同样。
- 混用与适配：有符号与无符号禁止隐式混用（算术、位运算、比较/相等、移位、赋值/初值/实参/返回/字段/集合元素），报 `有符号和无符号整数不能隐式混用，要显式转换` 或对应目标赋值诊断并带 `文件:行:`。无符号之间只允许安全加宽 `ushort → uint → ulong`，二元算术取更宽无符号；窄化、符号改变必须显式转换。无后缀整数字面量在无符号目标/运算中若值落在目标范围内按目标无符号类型适配（如 `ushort s = 65535; s + 1`）；带 `U`/`UL` 后缀的字面量类型固定，不能隐式收窄。无符号之间可比较（含不同宽度无符号）；有符号和无符号比较拒绝。
- 运算：无符号算术、位运算、一元 `-`/`~` 按位宽回绕（`ushort`/`uint` 结果掩到低 16/32 位，`ulong` 64 位自然回绕）；比较、`/`、`%`、`>>`、`>>>` 按无符号语义；左移保持无符号类型并按宽度掩码；常量折叠与运行时一致。移位计数：`ushort`/`uint` 左值沿用 mod 32，`ulong`（含 `usize`）用 mod 64（常量折叠、ZCP3、legacy 一致）；有符号既有行为不变。除零/取余零按既有规则报错/出错。
- 转换/常量/枚举：`(ushort)`/`(uint)`/`(ulong)`/`(usize)`/`(isize)` 是标量显式转换，按目标位宽截断/零扩展，有符号↔无符号保留低位位型（`(uint)-1L == 4294967295U`）；转 `float`/`double` 按无符号值解释。`const` 支持三种无符号类型并按范围检查（溢出报 `常量超出 ushort/uint/ulong 范围；需要截断请显式转换`）。枚举底层可写 `enum E : ushort / uint / ulong`（`usize` 等价 `ulong`），值按底层范围检查；`int` 枚举仍拒绝直接写无符号字面量常量（`int 枚举不能写无符号常量`）；`switch` 无符号选择子的 case 做范围检查。
- 布局/容器/泛型：`sizeof` 仍为 64 位一槽；`alignof` 为 `ushort 16`、`uint 32`、`ulong/usize 64`；`@Packed` 结构体/union/`span[T]` 按自然值宽 2/4/8 字节存取，`offsetof` 按位；ZCP3 指针算术步长 `ushort* 2`、`uint* 4`、`ulong* 8`。数组/列表/集合/映射、`for-in`、`span`、泛型实例、接口、闭包（ZCP3）、`const` 聚合和布局内建都支持无符号类型。
- 后端：默认 ZCP3/ZBIN 与 `--legacy` 都支持无符号读写、加减乘、位运算、比较、16/32 位除/余、左移/16/32 位右移、容器/打包/span/接口/泛型。旧 ZAP 只有有符号比较/移位且 `udiv` 只接受 `< 2^63`，因此 `--legacy` 对 `ulong`/`usize` 的 `/`、`%`、`/=`、`%=`（`无符号 64 位除法/取余只在 ZCP3/ZBIN 后端支持（--legacy 不支持）`）与 `>>`、`>>>`（`无符号 64 位右移只在 ZCP3/ZBIN 后端支持（--legacy 不支持）`）在 Sema 带 `文件:行:` 明确拒绝，不静默按有符号算错；legacy 64 位无符号比较用符号位翻转（`xor 0x8000000000000000` 后按有符号比较），`ulong` 转 `float`/`double` 做高位拆分转换。回归见 `Toolchain/obr-type-integers.test.mjs` 和矩阵 `unsigned_integers` / `ulong_high_division_shift`。

### 类型别名（using Alias = Type;）

- 语法：在 `.obr` 或 `.mr` 的文件顶层 / `namespace` 块顶层写 `using Alias = Type;`（前不能写可见性）；别名名字不能带命名空间限定，目标可为内置类型、已有 struct/union/enum/class/interface、集合/`span`/函数指针/`closure`、`const`/`volatile` 指针、限定名类型或另一个类型别名，支持链。可出现在 namespace 内，按该 namespace 全限定名或 `using` 使用。
- 展开与可见性：Sema 在 `combine` 前由 `src/type/Alias.cpp::resolveTypeAliases` 全局解析并展开为真实目标类型，别名不进入 ABI/符号/mangle；`.mr` 别名随头文件对导入方可见（用于变量/字段/函数签名/`new`/cast/泛型实参/`sizeof`/`alignof`/`offsetof`/`const` 聚合等），`.obr` 别名仅在声明文件内可见、不泄漏到其它源文件。头文件别名参与版本化 import/清单/对象/归档/链接，`.mr` 用别名写的函数头与 `.obr` 用真实目标类型写的实现按规范化目标类型匹配；共享库导出按真实目标类型生成符号。别名可用于泛型基名（如 `using BoxGen = Box; BoxGen[uint]`），可包装只读指针（`using Ptr = const long*;`）。
- 诊断（带 `文件:行:`）：成环 `类型别名成环 A`；重复定义 `类型别名重复定义 A`；与已有类型/命名空间/常量/函数同名分别报 `类型别名与已有类型/命名空间/常量/函数同名`；与 `using` 引入同名报 `类型别名 X 与 using 引入同名（using 冲突）`；未知/非类型目标报 `未知类型`/`类型别名目标不是类型`；内置/保留名报错；`using V = void;` 报 `类型别名不能指向 void`；别名可直接指向多级指针（`using PP = long**;`），但在已是指针的别名上再追加 `*`（如 `using P = long*; using PP = P*;`）仍保留旧限制并报 `只接受一层指针`；`using namespace A;` 的 A 是类型别名报目标不是命名空间；对别名带泛型实参报 `类型别名 ... 不能带泛型实参`。泛型类型别名 `using A[T] = ...;` 解析期报 `泛型类型别名暂不支持（后续）`。
- 后端：纯前端展开，默认 ZCP3/ZBIN 与 `--legacy` 一致；`closure` 等仍只在 ZCP3/ZBIN。回归见 `Toolchain/obr-type-alias-constptr.test.mjs` 和矩阵 `type_aliases`。

### 只读指针（const T* / const T**）

- 语法：`const T*` 表示指向只读值的指针；`const volatile T*` 与 `volatile const T*` 都接受并规范化为 `const volatile T*`（类型文本/重载/mangle 同一）。`const` 只能修饰指针类型（否则报 `const 只能修饰指针类型，要写 const T*`）；`volatile` 仍只允许单字标量点类型（含无符号整数）。多层只读 `const T**` / `const T***` 按同一前缀写法可用，`const` 作用于整条解引用链的最终点类型 `T`，分层规则见「多级指针（T** / T***）」。旧 `const 类型 名字 = 初值;` 常量声明保持不变，局部声明 `const T* p` / `const T** pp` 由前瞻与旧 const 声明消歧。
- 只读规则：`*cp`、`cp[i]`、`cp.field` 及其继承只读（结构体字段/下级字段）不可写：赋值、复合赋值、`++`/`--` 都报 `只读指针指向的值不能修改`；只读解引用不能作 `out`/`ref` 实参（`只读指针指向的值不能作为 out/ref 实参`）。指针变量本身可重新赋值；`null`/未初始化零仍可赋值和比较。只读位沿指针算术/下标/`++`/`--`（ZCP3）结果保留，并沿字段/集合元素/泛型实参/返回值传递。`const T**` 的中间指针槽 `*pp` 可写但类型为 `const T*`，终点 `**pp` 不可写。
- 转换与签名：`T* → const T*` 隐式允许（初值/赋值/返回/实参/字段/集合/泛型/函数指针/接口/闭包签名）；反向 `const T* → T*` 隐式拒绝并报 `只读指针不能隐式转成可写指针，要显式转换`；多层 `T** → const T**` 隐式拒绝并报 `可写多层指针不能隐式转成只读多层指针，要显式转换`（防 const 漏洞），反向 `const T** → T**` 同样拒绝；显式强转 `(T*)cp` / `(const T**)pp` / `(T**)cpp`（同点同层）作为低层写出口允许，是逃逸只读约束的唯一通道。`volatile` 位仍按既有规则逐位匹配：`volatile T* → const volatile T*` 允许（只加 const），`volatile` 与普通指针之间隐式互转仍拒绝（`volatile 指针和普通指针不能隐式互转，要显式转换`），涉 volatile 的显式转换仍只在同点同层之间放行。`const` 指针参与函数签名与重载（`f(long*)` 与 `f(const long*)`、`f(long**)` 与 `f(const long**)` 是不同重载），接口实现签名必须精确匹配 `const`。
- 后端：类型/只读检查属于前端，默认 ZCP3/ZBIN 与 `--legacy` 一致支持解引用/字段/集合/泛型/接口/函数指针；`const T*`/`const T**` 闭包签名与指针算术/下标/`++`/`--` 只在 ZCP3/ZBIN 支持（legacy 指针算术仍带 `文件:行:` 拒绝 `指针算术/下标只在 ZCP3/ZBIN 后端支持`）；显式强转写回两个后端都可用。回归见 `Toolchain/obr-type-alias-constptr.test.mjs`、`Toolchain/obr-multilevel-pointer.test.mjs` 和矩阵 `const_pointer_readonly` / `const_pointer_arithmetic` / `multilevel_pointer`。

### 多级指针（T** / T***）

- 语法与表示：类型名后可连续写任意多个 `*`（`T**`、`T***` 等）；词法 `**` 在类型位置按两个 `*` 计数，表达式前缀的连续 `*` 按逐层解引用解析，二元 `a ** b` 仍按原运算符。每个指针层都是 64 位 ZMP1 线性位地址；统一表示为 `Ptr` + `ptrDepth` 层数（0 兼容按一层）加基点类型；一层与旧表示/文本/mangle 逐字节一致，多层按星号数区分。
- 解引用与地址：`*pp` 得到 `T*` 左值，`**pp` 得到 `T` 左值，任意层同理，支持读/写/复合赋值/`++`/`--`/`out`/`ref` 实参；`&` 支持变量、指针变量、字段、下标和 `*p` 左值（定长数组整值、span 整值仍拒绝；类引用/接口/集合/回调/闭包变量的既有 `&` 地址字用法继续兼容，仅作地址字传 span 或转整数），`&p`（`p` 为 `T*`）得到 `T**`；`null` 可赋给任意层指针，`==`/`!=` 支持同点同层指针互比及与 `null` 比较，不同层或不同点类型隐式比较拒绝；整数进指针用显式转换。
- 非法目标：一层保留既有规则；二层及以上只接受标量、结构体、`@Packed struct`、union 或枚举作为最终目标，`void`、`string`、类、接口、集合、`span`、`array[T, N]` 定长数组、`fn`、`closure` 均带 `文件:行:` 明确定位拒绝（如 `多级指针不能指向 string`、`类名本身就是指针 C`）；`string*` 一层仍保留。结构体/`@Packed`/union/类字段、集合元素/键值、`span[T**]`、`array[T**, N]`、泛型实参、fn/closure/interface 签名、out/ref 均支持多层指针。
- `volatile` 分层：`volatile T**` / `volatile T***` 采用链式 volatile，沿解引用链的每一层（含中间指针槽和最终 `T`）读写都按 volatile 访问发出（保守且不静默丢 volatile，legacy 以 `vld.`/`vst.` 发出）；`volatile` 与普通指针（含多层）隐式互转仍拒绝并报 `volatile 指针和普通指针不能隐式互转，要显式转换`，显式转换只在同点同层放行，`volatile long double**` 仍因点类型不是单字标量拒绝。
- 别名与泛型：`using PP = long**;` / `using TP = long***;` 直接可用；已解析为指针的别名再拼 `*` 仍按旧诊断拒绝；泛型实参为指针时 `T*`/`T**` 文本按层数合并（如 `T=long*` 的 `T*` 得 `long**`），`sizeof(T*)`/`sizeof(T**)` 恒为 64 位指针槽。
- 指针算术与下标：默认 ZCP3/ZBIN 支持多级指针外层按元素 `T*`/`T**` 槽步长 8 字节移动：`pp + n`、`n + pp`、`pp - n`、`pp - qq`、`pp[i]`（返回 `T*` 左值）、`pp[i][j]`、`+=`/`-=`、`++`/`--`，并保留只读/volatile 层；`--legacy` 对多级指针算术/下标与一层一样带 `文件:行:` 明确拒绝 `指针算术/下标只在 ZCP3/ZBIN 后端支持`，不按位地址静默计算。原始指针算术无隐藏边界检查，越界/空指针解引用沿用既有停机口径。
- 后端与回归：多层解引用、读写、`&`、字段、集合、泛型、fn/closure/interface、out/ref 在默认 ZCP3/ZBIN 与 `--legacy` 一致；对象/归档/链接/共享库/驱动与调试侧车按新层数签名确定性工作。回归见 `Toolchain/obr-multilevel-pointer.test.mjs` 和矩阵 `multilevel_pointer` / `multilevel_pointer_arithmetic`。

类型：`byte` `short` `int` `long` `ushort` `uint` `ulong`（`usize` 等价 `ulong`、`isize` 等价 `long`）`float` `double` `boolean` `char` `string` `void`，以及任意层 `类型*` / `类型**` / `类型***` 多级指针（含只读 `const T*`、`const T**` 与 `const volatile T*`，见「多级指针（T** / T***）」）、`interface` 名和函数指针 `fn(参数): 返回`（可失败形 `@Fails fn(...)`，见「函数指针 fn(...)」）。接口变量可以指向实现该接口的类；通过接口调用方法时按对象头里的 class ID 查 itable 并动态派发，不走静态方法解析；链接程序和 PIE 仍用 class ID 比较链。类名是指针类型，指向该类的对象，再写 `类名*` 会拒绝。结构体名和 union 名是值类型。枚举名是它的底层整数，并记住这个枚举。指针的值是 ZMP1 线性位地址。`(long*)4096` 把整数当成位地址。结构体、枚举也可以写成 `(Pair*)地址`、`(Axis*)地址`，来源必须是整数。标量类型、布尔、char 和指针可以显式转换：`(int)`、`(long)`、`(short)`、`(byte)`、`(ushort)`、`(uint)`、`(ulong)`、`(usize)`、`(isize)`、`(float)`、`(double)`、`(char)`、`(boolean)`。显式转换按目标位宽截断：`int` 保留低 32 位并按有符号解释，`short` 保留低 16 位，`byte` 保留低 8 位，`ushort`/`uint`/`ulong` 保留低 16/32/64 位并按无符号解释（有符号↔无符号保留低位位型，如 `(uint)-1L == 4294967295U`），`char` 保留低 21 位并拒绝超出 `U+10FFFF` 的值，`boolean` 按非零为真；浮点转整数向零截断，NaN、Inf 或超出 64 位范围是运行时错误；无符号整数转 `float`/`double` 按无符号值零扩展，`ulong` 最高位为 1 时 legacy 用高位拆分转换保证正确。`(枚举名)表达式` 显式转成该枚举。`(名字)` 里，标量类型、指针类型和枚举名是转换；`+` `-` `*` `&` 以及紧跟着的 `(` 仍是括号。其它名字没有 `*` 时仍是括号。`(类名*)引用` 是类引用强转，来源必须是类引用：派生→基类免检（隐式方向本就允许），基类→派生按对象头 class ID 做运行时检查，检查失败停机、`rax` 是 -1（M3 落地失败值后改为抛出）；无关的两类之间拒绝转换；版本 1 的类没有对象头，不能做这种强转；`null` 直接通过。声明里再写 `类名*` 仍拒绝：类名本身是指针。`&` 取变量地址（`&函数名` 取函数地址，见「函数指针 fn(...)」），`*` 读写那个地址。对结构体变量取地址得到 `结构体*`，字段写成 `指针.字段`。

普通 `T*`（点类型为标量、结构体、`@Packed struct`、union、指针或枚举底层）在默认 ZCP3/ZBIN 后端支持指针算术：`p + n`、`n + p`、`p - n`（`n` 为整数或 `char`，拒绝浮点/指针；按真实布局步进：byte/boolean 1、short/ushort 2、int/char/uint 4、long/ulong/float/double/指针 8、普通结构体 `words×8`、packed 结构体/union `bits/8`），同点类型 `p - q` 返回 `long` 元素差；`p[i]` 读写元素，可赋值、复合赋值、`++`/`--`、作 out/ref 实参，规则同 `*p`（只读 `const T*` 仍禁止写入，算术结果保留只读位，见「只读指针」）；`p += n`、`p -= n`、`++p`、`--p` 同样按步长移动。多级 `T**`/`T***` 外层按指针槽步长 8 字节移动/下标：`pp + n`、`pp[i]`（返回 `T*` 左值）、`pp[i][j]`、`pp - qq`、`+=`/`-=`、`++`/`--`（见「多级指针（T** / T***）」）。`--legacy` 对指针算术/下标带 `文件:行:` 明确拒绝，绝不按位地址静默计算；类/接口引用、string/集合、函数指针不做指针算术并明确拒绝。原始指针算术不做隐藏边界检查（安全切片仍用 `span[T]`）；空指针/越界解引用与既有 `*p` 同一停机/失败口径。显式堆接口在 `import memory;` 后可用：`memory::alloc(long bytes): byte*` 返回至少 16 字节对齐且清零的显式堆块，`bytes <= 0`、超大或堆耗尽返回 `null` 不 halt；`memory::free(byte* block): long` 对 `null` 和成功释放返回 0，对未对齐/非法/重复释放/块头块尾损坏返回 -22。显式块与编译器 bump 分配（字符串/集合/闭包/fail 等自动对象）共用 DATA 堆高水位、互不踩踏；`free` 只回收显式块、不回收自动对象（无 GC），仅 ZCP3/ZBIN 可执行/驱动支持（默认 `-pie` 兼容布局可用），`--legacy` 与 `-shared` 在 Sema 明确拒绝；不要和 guest 任务窗口堆 `obr.mem.heap` 混用。回归是 `Toolchain/obr-pointer-memory.test.mjs`。

`array`、`list`、`set`、`map` 不是关键字，只在类型位置写成 `array[long]`、`array[long, 4]`（内联定长数组，见专节）、`list[string]`、`set[long]`、`map[string, long]`。后面紧跟名字才是声明，所以 `set(地址, 值)` 仍是函数调用。集合已经是一个 64 位堆引用，再写 `array[long]*` 会拒绝。元素可以是标量、枚举、类、指针、结构体（装箱副本，见「结构体」），或另一层集合；集合的键不能是结构体。`null` 可以赋给集合，未写初值的局部变量是 0，拿去用会在运行时停机。集合的 `==` 和 `!=` 比的是引用，包括和 `null` 比。没有垃圾回收，堆只往后长。

`new array[long](n)` 要一个整数长度，负数停机，0 只有头。`new list[string]()`、`new set[long]()`、`new map[string, long]()` 不要参数。`length` 读字 0 的个数。`下标` 给数组、列表和映射。数组和列表越界停机（版本 2 是失败值 code 1）；字符串下标仍是只读的 `char`。映射的 `m[k]` 读出当前值，和 `get` 一样，没有这个键就停机（版本 2 是失败值 code 3：接住后不再停机，未接住终止且 `rax` 是 -3）。`m[k] = v` 写入，和 `put` 一样：已有的键换值，个数不增加；没有的键就放进去。集合没有下标，写出来编译失败。后缀可以任意交错：`a[0].b`、`a.b[0].c`、`a.pop().x` 都能写。列表有 `push` 和 `pop`，空列表 `pop` 停机。集合和映射有 `has`、`add` 或 `put`、`remove`；映射还有 `get`。`add` 遇到已有的键什么都不做。`put` 换掉原值，个数不增加。`remove` 没有这个键也成功。正例是 `examples/map-index.obr`（写入、读回、覆盖已有键）和 `examples/map-index-miss.obr`（缺键停机）；`examples/bad-set-index.obr` 仍然编译失败。

数组在堆上先放长度，元素从后面每 64 位一个。普通数组下标的元素位地址用客程序也能写的 `aidx`：成功时结果寄存器是数组对象加 64 再加下标乘 64，下一条能执行就表示这次成功。空指针停机且不改结果。下标为负或大于等于长度时不写元素地址；没人接失败就停机且 `rax` 为 -1；有 `try` 或 `@Fails` 接住时，编译器发出 `aidx r0, r0, r1, 1`，成功时 `r1` 为 0，失败时 `r1` 为 1，再走原来的失败对象。热路径不再 `call obrcidx`。列表下标仍调用 `obrlidx`。列表再放容量和缓冲区指针，满了就加倍。集合和映射用开放寻址：头上是个数、容量和槽指针，槽里是状态、键，映射再加值。状态 0 是空，1 是在用，2 是删过。整数键按位混合，字符串键按码点累加，其余按引用相等。

`byte` 是 8 位无符号八位组，不与其他数值隐式混合。关系运算两侧必须是同一有符号整数类型、都是 char，或两侧都是无符号整数（无符号可不同宽度，按无符号语义比较）；有符号与无符号比较拒绝；`==` 两侧类型相同（两侧均为无符号整数时允许不同宽度），有符号与无符号不能比较。两侧都是 `string` 时，`==` 和 `!=` 按 Unicode 标量内容比较：同一引用相等；两份空字符串相等；标量序列不同为假。字符串可以是空引用：未写初值的 `string` 是 0，`undefined` 赋给 `string` 也是 0。空引用与空引用相等，空引用与任何字符串对象不相等，包括空字符串 `""`。`null` 字面量不能赋给 `string`，也不能和 `string` 比较。类引用、接口引用、函数指针、整数、枚举和集合的 `==` 仍按原来的规则。正例是 `examples/string-eq.obr`。`+` 碰到 `string` 或 `char` 是拼接。`&&` 与 `||` 短路。`?:` 右结合。有符号移位先把值收成 32 位，计数对 32 取模；无符号左值 `ushort`/`uint` 的移位计数沿用 mod 32，`ulong`/`usize` 用 mod 64，结果保持无符号左值类型并按位宽掩码（常量折叠、ZCP3、legacy 一致）；无符号算术/位运算按位宽回绕，比较、`/`、`%`、`>>`、`>>>` 按无符号语义，有符号与无符号禁止隐式混用。整数 `/` 和 `%` 除以 0 是运行时错误（常量折叠报错）。浮点 `/` 除以 0 失败。浮点 `%` 是 `fmod`。`int` 可以加宽成 `long`，`short` 可以加宽成 `int/long/float/double`，`char` 可以加宽成 `int` 或 `long`；无符号只允许安全加宽 `ushort → uint → ulong`，二元算术取更宽的无符号类型。赋值时有符号存量收窄 `long` 可以收窄成 `int` 或 `short`、`int` 可以收窄成 `short`，按目标位宽截断；无符号窄化与有符号↔无符号改变都必须显式转换。`byte` 仍不与别的数值混用。其它缩窄、浮点转整数、布尔与数值互转都必须写显式转换。不带后缀的整数字面量按值落 `int`（放得进 32 位有符号）/`long`（放得进 64 位有符号）/`ulong`（更大），含 `0x`；`U` 是 `uint`，`L` 是有符号 `long`，`UL`/`LU`/`ULL` 是 `ulong`，后缀大小写不敏感，越界在词法阶段带 `line N:` 报错。无后缀字面量在无符号目标/运算中若值落在目标范围可按目标无符号类型适配；带 `U`/`UL` 的字面量类型固定，不能隐式收窄。`long` 比较要用 `0L`。当前后端把 `float` 和 `double` 都存成二进制 64；`float` 与 `double` 之间的显式转换不改变位型。新增的 `float32`/`long double` 为真 binary32/binary128，见「float32 与 long double（真 IEEE binary32 / binary128）」。

未写初值的局部变量是 0。`undefined` 可以赋给基础类型，布尔上下文为假。`null` 在布尔上下文为假。`static` 只在第一次执行到声明时赋初值。`public static` 与 `private static` 只是写出 `static` 的两种前缀，不检查可见性。

语句：`if` / `else`、`while`、`for (初始; 条件; 步进)`、`for (var[类型] 名字 in array/list/set/map/span/string)`、`for (类型 名字 in array/list/set/map/span/string)`、`for (已有变量 in array/list/set/map/span/string)`、`switch (整数、枚举或 string) { case 常量: ... default: ... }`、`break`、`continue`、`fallthrough;`、`return`、`goto 标号` 与单独成句的 `标号:`。`for` 的空条件当作真。`continue` 先做步进再回到条件。`for-in` 先求值集合一次：`array`/`list`/定长数组按下标遍历，`string` 按 Unicode 标量从 0 走到 length-1；类或接口只要实现 `Iterable`（`deRfun hasNext(): boolean;` 和 `deRfun next(): 元素类型;`）就按 `hasNext`/`next` 遍历。`break` 跳出循环，`continue` 进入下一次下标或下一次 `hasNext`。循环变量类型必须和元素类型一致；`Iterable` 需要 `#VERSION 2`，没有泛型时 `next` 通常返回 `long`。ZCP3 的类接收者与 `Iterable` 接口接收者还支持 `next()` 返回 struct、`@Packed struct`、union 或 span：结果经隐藏目的槽返回，每轮按值复制到循环变量，修改循环副本不会回写隐藏返回块或迭代器源值；聚合类型的种类和名称必须完全一致，span 的元素类型也须一致。legacy 后端仍拒绝接口聚合返回。`break`/`continue`、循环体每轮 defer 与析构 LIFO 不变，array/list/set/map/span/string 的遍历规则不变。迭代规则：array 长度固定，元素写入对后续迭代可见；list 在循环开始时记下长度，循环中 push 不会扩展本次遍历，pop 等缩短后按当前长度提前结束，不越界；set/map 按后端当前内部存储顺序遍历（legacy 跳过空槽与墓碑，ZCP3 扫紧凑数组），不作排序承诺；入口快照初始元素个数，set 的 add 或 map 的 put 触发 rehash/扩容不扩大本轮可产出键数的上限，remove 或逐项删除清空会按当前个数提前结束，每轮重读容量和槽指针以避免失效地址，结构修改后具体访问哪些成员不作稳定承诺；map 没有单独 clear 原语，逐项 remove 即清空；`for (K key in map)` 只遍历键，值由用户在循环体中通过 `map[key]` 获取，map 的值类型不参与循环变量匹配；循环变量是元素/键的值或引用拷贝，set 的元素描述和 map 的键描述必须精确一致（含枚举名、指针点类型/volatile、类/接口名和 fn 签名），struct/union/span 聚合键明确诊断拒绝；span 在入口快照 data/count，负 count 和空切片不进循环，每轮按元素类型精确读取并复制到循环变量，改写源 span 头不改变本轮地址与长度，底层元素写入对后续迭代可见；自定义 Iterable 每轮重新调用 `hasNext`/`next`，body 内修改迭代器状态会影响后续迭代。null 集合是运行时错误。字符串的循环变量必须是 `char`，否则编译失败；`for (char 名字 in 字符串)` 和 `for (var[char] 名字 in 字符串)` 都是声明。空串不进入循环体。空引用和 null 集合一样停机。字符串不可变，按进入循环时的长度走完。`break` / `continue` 与 array/list 的 for-in 相同。正例是 `examples/string-span.obr`，变量不是 char 见 `examples/bad-string-for.obr`。`break` 跳出最近的循环或 `switch`；`continue` 只能写在循环里。`switch` 的选择子是整数或枚举时，case 常量必须是整数或枚举、不能重复；选择子是 `string` 时，case 必须是字符串字面量或 `const string`，按标量内容命中，内容重复编译失败，不走跳转表。最多一个 `default`。选择子是枚举时，case 要写成同一个枚举的 `名字::值` 或 `(枚举名)表达式`；正例是 `examples/string-eq.obr`，重复字符串 case 见 `examples/bad-switch-string.obr`。空 case 共享下一段 case/default 体；非空 case 默认执行完即跳出，不隐式 fallthrough，需要时写 `fallthrough;`。密集整数 case 在原生映像里用跳转表，稀疏 case 和链接程序用比较链；这属于代码生成策略，不改变语义。`++` / `--` 用于数值可赋值左值：局部变量（含 `ref` 形参）、普通/嵌套结构体字段、类字段、packed 结构体与 union 的数值成员、array/list/span/定长数组/指针下标和 `*指针`；一层 `T*` 与多级 `T**`/`T***` 指针变量也支持 `++`/`--`（一层按点类型步长，多级按外层指针槽步长 8，同指针算术段；legacy 拒绝多级/一层指针算术）。prefix 返回写回后的新值，postfix 返回旧值；base 和 index 各求值一次，list 在两者都完成后定位元素，index 内 `push` 扩容不会使命中地址失效。普通结构体/类字段和 array/list 槽保持 64 位访问，packed/union/span/指针按目标值宽读写；volatile 解引用在 legacy 使用 `vld` / `vst`。`map` 下标、枚举、非数值、非左值、const、span 的 `.data` / `.count` 和 `out` 形参仍拒绝；只读指针指向的值（`*cp`、`cp[i]`、`cp.field` 及继承只读）不可作写目标，见「只读指针（const T*）」；一般复合赋值的既有范围不变。双后端回归是 `Compiler/ObrCompiler/tests/update-lvalue.obr` 与 `Toolchain/update-lvalue.test.mjs`。

`__zap__ {` 与 `}` 之间的每一行原样成为 ZAP。唯一的改写：`load.64` / `store.64` 的立即数若正好是 0 号核心的帧指针字 `70729728`，编译器换成当前布局的帧指针字（`-pie` 用用户窗口，`-slot` 用该核心的槽）。其它立即数不动。`main` 没有参数、函数体又只有这一条时，这些行放在程序开头，没有 `call main`，也没有栈帧。带 `array[string]` 的 `main` 不走这条捷径。`lea r目的, r基址, 位移` 是没有变址的寻址：目的等于基址加上这个位移，位移要放得进有符号 32 位。它和五操作数的 `lea` 是同一条处理器指令。`aidx r结果, r数组, r下标` 算出数组元素位地址。不写下标检查的第四个立即数时，越界把 `rax` 写成 -1 并停止；写成 `aidx r结果, r数组, r下标, 1` 时越界不停止，`r1` 写成 1，成功时写成 0，结果寄存器不能是 `r1`。空指针两种都停机且不改结果。

不递归、不含 `__zap__` 的函数，若只被调用一次，就在那一处展开，不再另外输出一份函数体。没有循环、没有 `goto` 和标号、没有 `static` 的函数，多次调用时只有展开后的副本总量比「一份带标签的函数体，加上各处 `call`」更小，才在每一处展开；副本不会更小就留一份函数体。更长、带循环，或展开会让映像变大的，只输出一份，调用处用 `call`。`main`、`export` 和被取地址的函数始终输出。最终映像里，从 `main`、导出符号和被取地址的函数出发到不了的函数不写入；系统调用分发、函数指针，以及接口和覆盖表里的目标仍保留。`obrc -c` 仍保留对象里可供其他单元链接的函数。调用结果与展开时相同。

## 程序入口参数

`deRfun main(): int` 仍是入口，能编、能跑。也可以写成 `deRfun main(array[string] args): int`。形参要么没有，要么恰好一个按值的 `array[string]`。多于一个、不是 `array[string]`、或带 `out` / `ref`，编译失败「main 要么没有参数，要么只有一个 array[string]」。同一个程序里名叫 `main` 的函数只能有一份。

有这个参数时，进入 `main` 之前的序言读任务窗口里已经放好的参数块，收成 `array[string]` 再调用。程序自己不写 home，也不 `import obr.sys`。界限用 `query(1, 8, core())`，和 `obr::sys::home` 一样。块的起点是界限加上 `65536 * 64`（512 KiB），和 `obr::proc::args` 一样，不另做布局。字 0 是个数，含程序名。每条长度在 `+256` 起、一条一个字。UTF-8 八位组从 `+16640` 起，相邻隔 8 位；下一条的起点是前面各条长度之和，和 `obr::sys::argLen` / `argPtr` 一样。`args[0]` 是程序名，后面是参数。块里的个数含程序名，所以没有额外参数时长度是 1。个数不在 0 到 128、某条长度为负、八位组总数超过 8192，或八位组不是合法 UTF-8 时停机。解开后是堆上的标量串：字 0 是标量个数，从 +64 位起每个标量 32 位。无参 `main` 不读这块，启动序列和以前相同。正例是 `examples/main-args.obr` 与 `examples/main-plain.obr`；`examples/bad-main-int.obr` 等形参不对的源文件编译失败。

## 结构体

```text
struct 名字 { 类型 字段; }
struct 外层 { 内层 嵌套; long 标量; }
```

- 结构体是值。局部变量占连续的 64 位槽，每个标量字段一槽，嵌套结构体就地展开。未写的字段是 0。
- `变量.字段` 读写字段。`变量.嵌套.字段` 按偏移相加。没有方法，没有继承，不能 `new`。
- 整份赋值和初值是**按值拷贝**：`副本 = 原件`、`Pair q = 原件`，右边可以是变量、字段、下标或调用结果（同类型），拷贝后互不影响。不能是 `static`。
- **按值传参**：结构体实参展开成字传进函数（参数多时超过 6 个字的部分走软件栈），函数内改动副本不影响原件。方法同样收结构体参数。
- **按值返回**：`deRfun make(...): Pair { ... return p; }` 返回一份拷贝；可以直接接初值 `Pair q = make(5)`、赋值 `r = make(1)`。单独写成语句时，编译器留一块临时落点再丢掉，调用仍可失败。legacy 后端接口方法不能返回结构体；ZCP3 接口方法可以按值返回结构体，包括 `Iterable.next()` 的聚合元素。
- **集合元素**：`list[Pair]`、`array[Pair]`、`map[string, Pair]` 都能放结构体——存进集合的是**装箱副本**，取回（`push`/`pop`/下标/`get`）再拷一份出来，所以改原件不影响集合里那份，取回的改动也不回写集合。**集合的键不能是结构体**（键按引用散列，值语义会丢）——`set[Pair]`、`map[Pair, ...]` 编译失败。三元表达式不能选结构体值。结构体之间 `==` 不支持（按字段比较）。
- 结构体不能直接或间接把自己嵌进自己。字段可以是 `结构体*`。
- 类的字段仍是一个指针或标量，不能内嵌结构体。
- 字段前写 `@Packed` 时改字节密度布局（无填充、字段按值自然宽度连续摆放），见下一节。

## packed 结构体与 union（M-G）

```text
@Packed struct NasFrame {
  byte kind;
  byte flags;
  short length;
  int sequence;
  long offset;
}
union Bits { long whole; int low; short half; byte first; }
```

- `@Packed` 注解写在 `struct` 声明前（没有新关键字）。字段按值自然宽度连续摆放、无填充：byte 8、short 16、int/char 32、long/float/double/指针 64 位。
- 字段偏移是位偏移且必须 8 位对齐（八位组粒度）；字段宽度都是 8 的倍数，合法声明一定对齐。字段只能是标量、指针、枚举或另一个 packed 结构体；普通结构体是槽密度，没有单一段的字节宽度，嵌进 packed 时编译失败（`bad-packed-align.obr`）。
- `sizeof(packed 结构体)` = 各字段宽度和上取整到 8 位（位）；`alignof` = 8（八位组粒度）；`offsetof` 同 M-A 单位（位）。值占 ceil(sizeof/64) 个 64 位字，整值赋值按字节精确拷贝（只搬 ceil(sizeof/8) 个八位组，不盖块尾填充）。
- packed 结构体的字段读写自动走字节密度：`ldi`/`sti` 的 octet/16/32/64 面，地址 = 基址 + 位偏移。`(NasFrame*)地址` 强转后直接读写字段，是 NAS 帧、协议头、描述符的最短写法（`packed-wire.obr` 与手算八位组逐字节一致）。
- 未标注 `struct` 的布局完全不变（ABI 只加法）。packed 结构体不能用常量聚合字面量（常量表按槽写）；集合元素仍可放 packed 结构体（装箱副本按字节块拷贝，字段访问仍是字节密度）。
- `union 名字 { 成员; }`：成员全在偏移 0，裸重解释、无 tag；判别式 union 用既有 class+enum 组合表达，不入语言。`sizeof(union)` = 成员 sizeof 最大值（标量/指针按 64 位槽，packed 结构体按 bits），值占 ceil(sizeof/64) 个 64 位字。
- union 成员只能是无析构的值类型：标量、指针、枚举、packed 结构体。带析构的类引用入 union 编译失败；普通结构体、切片、字符串、集合、接口也不能作成员。
- union 成员按自己的值宽度读写（byte 8 / short 16 / int 32 / long 64），地址都是 union 起点 0；写窄成员只覆盖自己的字节，其它位保持。整值赋值只允许同一个 union（按字节精确拷贝）。
- union 与 packed 结构体都不能比较、不能作三元结果。union 不能放进集合/类字段/结构体字段；packed 结构体同结构体：不能作类字段，可以作普通结构体的字段（按字块内嵌）与集合元素（装箱副本）。legacy 后端的接口方法和函数指针签名不能按值收/返回 union 或 packed 结构体；ZCP3 接口方法与函数指针支持这两类聚合值，`Iterable.next()` 也可返回它们供 `for-in` 遍历。
- 端序原语在 `obr.sys.oct`：`le16/le32/le64`、`be16/be32/be64`，单参 = get、双参 = put，地址是位地址、相邻八位组隔 8 位。实现用乘除不用移位（避开现存「移位收成 32 位」的限制）；负数按二进制补码。
- **两种密度**：结构体/类是槽密度（字段隔 64 位）；packed 结构体与八位组区是字节密度（隔 8 位）。取 packed 字段用字段访问，取原始八位组用 `memory::*`；`memory::*` 与 `(T*)地址` 强转是两密度之间的桥。

## 切片 span[T]

```text
var[span[byte]] s = span[byte](地址, 个数);
var[span[byte]] t = s.sub(起, 个数);
```

- `span[T]` 是**两字值类型**：元素位地址 + 元素个数。无对象头、零分配、不进任务结构；
  按结构体值语义传参/返回（返回走隐藏目的槽），赋值是两字拷贝，`sizeof(span[T])` 是 128、`alignof` 是 64。
  只在类型位置识别 `span[T]`；裸 `span(...)` 调用保持现状（`obr::ui::span`、`obr::text::span` 不受牵连）。
- 构造 `span[T](地址, 个数)`：地址来源必须是指针或整数位址（沿 `(long*)4096` 强转口径），个数是整数。
  构造不分配、不检查；负个数的切片任何访问都越界。
- **元素步长按真实布局字节宽度**：标量/指针/类引用/fn 按自然宽度（byte/boolean 1、short/ushort 2、int/char/uint/float32 4、long/ulong/float/double/指针/fn 8、long double 16），普通 struct `words×8`、`@Packed struct` 与 union `bits/8` 向上取整、枚举取底层宽度；嵌套定长数组按内层数组补齐后的存储字节数。
  `s[i]` 取元素、`s[i] = v` 写元素按这个步长在八位组区走；`byte` 元素读出压回 0..255，`boolean` 是 0/1。
- `span[T]` 元素类型只接受标量、指针、类引用、枚举、`fn(...)`，ZCP3 另外只接受 `struct`、`@Packed struct`、`union`、`long double` 与 `float32`；string、集合、接口、void、定长数组、嵌套 span 和 closure 拒绝。
- 值元素切片（ZCP3）：`s[i]` 按值读出，修改副本不回写底层；`s[i].field = v`、`s[i].field += v` 和字段 `++`/`--` 直接修改并回写底层；`s[i] = v` 整值回写同一类型；`s[i]` 可作 `out`/`ref` 实参。`s[i]` 下标、复合赋值和 `++`/`--` 对数值/指针元素可用（含 `span[float32]`、`span[long double]`）。
- legacy 的 span 下标复合赋值仍拒绝；legacy 对新增的 struct/union/long double/float32 值元素切片带 `文件:行:` 明确拒绝，既有标量/指针/枚举/fn 切片行为不变。
- `s.sub(起, 个数)` 子切片：起/个数非负且起 + 个数 ≤ `s.count`，返回两字新值（`data + 起 × 步长`、个数）；越界为失败值 `code = 1`，值元素切片仍按真实布局步长移动。
- 值元素切片的 for-in 每轮按元素真实步长复制一份值到循环变量，修改循环副本不回写底层，底层元素写入对后续迭代可见；负 count 和空切片不进循环。
- `.data` / `.count` 读两字（元素位地址、元素个数），只读不写；`span` 变量不能取址，要地址写 `.data`。
- **下标与子切片越界是 Plan 2 失败值**（`code = 1` 下标越界；`?` / `throw` / `fail.of` 可接；
  未接住终止 `rax = -code`），不 halt、不另设停机。写越界（`s[i] = v`）同一种失败。
- **槽密度区不用 span**：array/list/set/map 的元素槽是 64 位字，不迁 span；数组、列表和映射用下标，集合没有下标；
  span 只面向八位组密度区（`memory::*`、计数字符串、`obr.sys.nas` 读写缓冲这类 (address, count) 面）。
- legacy 后端接口方法不能按值收 span 参数、也不能返回 span（同结构体）；ZCP3 接口方法支持按值收/返回 span，`Iterable.next()` 也可返回 span。`out` / `ref` 形参可以收 `out span[byte]`
  这类出参（一个地址字指向调用方两字切片，见「出参 out / ref」）；
  类字段不能内嵌 span；span 不能是 `static`，三元表达式不能选 span 值，span 之间 `==` 拒绝（按 `.data`/`.count` 比较）。
- 库里的 span 形态：`obr.sys.oct` 的 `copy/zero/get/put/eq`、`memory::copy/fill/eq`、`obr.sys.nas` 的
  `read/write` 缓冲与 `listAt` 的 raw 分页缓冲都用 `span[byte]`；`read/write` 的存量 `(address, count)` 签名转调 span，目录分页走 ZNP2 list64 的 64 位 snapshot/cursor，旧固定目录窗/`readdirCached`/`readdirAt` 已删除。
  `obr.sys.oct` 的 span `get/put` 标 `@Fails`（下标越界 code 1），`copy/zero/eq` 不失败。
- ZCP3 可把局部 `span[byte]`（含 `.data + 常量偏移`）的规范 `while` 循环降级为 `repeat`、`move`、`span`、`locate`、`compare`、`scan`；循环入口快照相关 `.data/.count`。起始下标、空循环、块长、剩余容量、MMIO/当前帧/操作数槽重叠均有运行时守卫，失败回退完整原标量循环；动态复制只在目标不高于源或范围不重叠时降级，错误方向重叠与 volatile 回退。裸地址、其他元素类型及 vector/transcode/spread 不在此扩展内。

## 内联定长数组 array[T, N]（方向 A）

```text
array[int, 4] v;
array[array[int, 4], 3] m;
```

- `array[T, N]` 是内联定长数组值类型，N 必须是正整数整数字面量；与堆集合 `array[T]` 分开，`array[T]` 的堆引用语义、`new array[T](n)` 和下标行为不变。多维写成嵌套 `array[array[T, M], N]`，行主序连续。
- 元素按行主序连续存放，元素步长 = 元素类型真实布局字节宽度（标量/指针/枚举按自然宽度，普通 struct `words×8`，`@Packed struct` 与 union `bits/8` 向上取整，float32 4，long double 16，嵌套定长数组按内层数组补齐后的存储字节数）；元素之间无额外填充，整个数组值按 64 位字补齐。`sizeof(array[int, 4])` 按位返回补齐后的存储跨度（128），`alignof(array[T, N])` 是元素自然宽度（位），`offsetof` 按结构体字段的词槽位偏移计；嵌套定长数组的步长是内层数组补齐后的存储字节数。
- 元素类型只接受标量、指针、枚举、普通 struct、`@Packed struct`、union 或嵌套定长数组；string、堆集合、接口、fn、closure、span、void 明确拒绝。
- 局部变量、参数、返回值、普通结构体字段、嵌套数组、array/list 元素（及 map 值）都按值拷贝，不分配堆对象、无 GC、无对象头。类字段、union 成员、`@Packed` 结构体字段、`static`、`const`、`new array[T, N]`、整值取址和 `array[T, N]*` 明确拒绝。
- `a[i]` 支持读/写/复合赋值/`++`/`--`/`out`/`ref` 实参（索引可为变量或常量），`length(a)` 返回 N，for-in 每轮复制元素值；负索引或 `i >= N` 是失败值 `code = 1`（`try`/`@Fails` 接住，未接住按既有失败链停机 `rax = -1`）。定长数组是值类型、无空引用，N 必须大于 0，没有数组字面量。
- `&a[0]` 取首元素地址，可与指针和 `span[T](&a[0], N)` 互操作；嵌套数组用 `&a[i][0]`。`sizeof`/`alignof`/`offsetof` 折叠为常量。
- 支持别名、泛型、namespace/using、`const T*`、对象/归档/链接、驱动和调试侧车；legacy 对声明、字段、参数/返回和布局内建带 `文件:行:` 明确拒绝。

## 元组 tuple[T1, T2, ...]（批次 3A）

```text
using T = tuple[int, long];
T t = (1, 2L);
tuple[long, long] p = makePair();
var (a, b) = p;
int x = t[0];
t[1] += 3L;
```

- `tuple[T1, T2, ...]` 是内联元组值类型，至少两个元素，元素类型可以异构，允许标量、无符号、float32、long double、指针、struct、`@Packed struct`、union、枚举、string/集合引用、span、定长数组、fn、closure、嵌套 tuple/Option/Result。类型位只认「tuple[」形态，`tuple` 不是新保留字（变量/函数名不受牵连）。
- 构造表达式 `(e1, e2, ...)` 至少两项，从左到右各求值一次；单元素 `(e)` 仍是括号表达式，没有逗号运算符。元组可用于变量、参数、返回值、普通结构体字段、数组/list/map 值、泛型、别名、namespace/using、fn/closure/接口聚合签名；类字段、union 成员、`@Packed` 结构体字段、`static`、`const` 与普通聚合一样明确拒绝或按既有规则处理。
- 元组解构：语句 `var (a, b, ...) = expr;` 将 RHS 求值一次后按值复制到当前作用域的多个局部变量（变量类型由元组元素类型推断，数量必须匹配，变量名不能重复，`static var (...)` 不支持）；支持任意顶层元组值、函数返回元组、嵌套元组（通过后续下标展开）和块内遮蔽；绑定变量留在当前作用域，可用于后续语句、out/ref/取址等，行为与逐个显式声明等价。
- 布局按普通聚合值规则：每个元素按 64 位字槽连续存放，long double/span/closure 占两槽，struct/定长数组按自身存储宽度；无堆分配、无 GC、无对象头。`sizeof(tuple[...])` 是字槽跨度（位），`alignof` 是元素最大自然宽度（位）。赋值/传参/返回/字段/集合元素都按值复制，互不影响。
- `t[i]` 只接受编译期常量下标（支持字面量/常量表达式），越界或负下标编译期定位报错；变量下标明确拒绝并提示只支持常量索引。支持读/写/复合赋值/`++`/`--`/`out`/`ref` 实参，嵌套写 `t[0][1]`；`&t[0]` 可取元素地址（结构体聚合可取址规则），`&t` 与普通结构体一致。`length(t)` 在 Sema 折成 `int` 常量并可用于常量初值（操作数不求值）。元组不能直接 `==`/`!=` 比较，三元表达式不能选元组值（同结构体规则）。
- 默认 ZCP3/ZBIN 支持含 float32/long double/定长数组/span/fn/closure 的元组及接口/fn/closure 聚合签名；`--legacy` 支持普通聚合元组，但对 float32/long double payload 带定位拒绝，对接口聚合返回、聚合 fn 签名和 closure 保持既有拒绝规则。回归见 `Toolchain/obr-tuples.test.mjs` 和矩阵 `tuple_values` / `tuple_float_long_double`。

## Option[T] / Result[T, E] 标准值类型（批次 3A）

```text
using Maybe = Option[long];
Maybe a = some(42L);
Maybe b = Option[long]::None;
long x = a.unwrapOr(7L);
long v = a.unwrap();
Result[long, string] r = Result[long, string]::Ok(5L);
```

- `Option[T]` 与 `Result[T, E]` 是编译器内建泛型值类型，类型位按「Option[」「Result[」上下文识别，不新增关键字。`T`/`E` 支持当前值类型（标量、无符号、float32、long double、指针、struct、tuple、union、string/集合引用、span、定长数组、fn、closure 及嵌套 Option/Result）；legacy 按既有聚合能力支持普通子集并对 float32/long double 等明确拒绝。
- 构造入口：`some(v)` 按 `v` 推断 `Option[T]`，`none[T]()`、`ok[T, E](v)`、`err[T, E](e)` 需对应类型实参；显式写法是 `Option[T]::Some(v)`、`Option[T]::None`、`Result[T, E]::Ok(v)`、`Result[T, E]::Err(e)`；类型别名也支持 `Maybe::Some`/`Maybe::None`。`some`/`none`/`ok`/`err` 只在没有同名用户函数时作为内建构造入口。payload 类型必须匹配，不要求手写内部布局。
- 布局是内联值：`Option` 为 tag 字 + payload 存储，`Result` 为 tag 字 + 成功/错误 payload 存储；tag 0 表示 None（含未初始化默认零值，Result 未初始化 tag 0 既非 Ok 也非 Err），1 表示 Some/Ok，2 表示 Err；无堆分配、无 GC、无对象头，多字 payload 按值完整复制。`sizeof`/`alignof` 按对应合成聚合计算。可放变量/参数/返回值/普通结构体字段/数组/list/map 值/嵌套值；类字段、union/@Packed、`static`、`const` 按聚合规则拒绝，set/map 键沿用结构体键拒绝口径；不能直接 `==`/`!=` 比较或使用三元表达式，内部字段名不可访问。
- 方法：`isSome()`/`isNone()` 返回 `boolean`，`isOk()`/`isErr()` 返回 `boolean`；带默认值安全取值 `unwrapOr(default)`、`unwrapErrOr(default)`；不安全取值 `unwrap()`、`unwrapErr()`。无值/错误取值走既有失败值通道：Option None 的 `unwrap` 失败码是 `5`，Result Err 的 `unwrap` 失败码是 `6`，Result Ok 的 `unwrapErr` 失败码是 `7`，都可由 `try`/`catch (fail e)` 的 `e.code` 接住或由 `@Fails` 传播，未接住按既有失败链终止且 `rax = -code`；失败取值需要 `#VERSION 2`，其余判定和 `unwrapOr`/`unwrapErrOr` 不依赖失败值。
- 求值顺序与值语义：接收者和实参各求值一次，`unwrap` 等按值复制 payload；默认值参数在调用时求值。别名、泛型函数/类方法、namespace/using、结构体字段、集合值、fn/closure/接口按各后端既有聚合规则工作；ZCP3 接口/fn/closure 聚合返回/参数可用，legacy 仍带定位拒绝接口聚合返回、聚合 fn 签名与 closure。回归见 `Toolchain/obr-option-result.test.mjs` 和矩阵 `option_result_values`。

## 复数值 complex[T]、定点 fixed[F] 与向量 vector[T, N]（批次 3B）

```text
using CD = complex[double];
CD z = complex[double](1.0D, 2.0D);
double re = z.re;
z.im = -2.0D;
CD cj = z.conj();
using Money = fixed[16];
Money m = fixed[16](1.5D);
long raw = m.raw();
using VI = vector[int, 4];
VI v = vector[int, 4](1, 2, 3, 4);
int x = v[0];
v[1] += 10;
```

- `complex[T]` 是内联二分量值类型，T 只接受 float32、float、double、long double，其中 float/double 沿用 binary64、float32/long double 使用真实 binary32/binary128 分量运算。构造用 `complex[T](re, im)`、`complex[T](re)`（虚部为 0）、推断形 `complex(re, im)`（要求两个分量同浮点类型）和显式转换 `(complex[T])scalar`；分量字段 `re`/`im` 可读写，方法有 `conj()`、`real()`、`imag()`，`abs()` 因当前没有平方根内建而带定位诊断明确拒绝。不同 T 的 complex 之间、complex 与标量之间只允许显式转换，复数转标量取实部并按既有标量转换处理。运算支持同 T 的 `+ - * /`、一元 `+/-`、复合赋值 `+= -= *= /=` 与 `== !=`；相等按分量浮点相等（+0 与 -0 相等，含 NaN 时相等为假、不等为真）；不支持与实数或不同 T 隐式混算、`%`、关系比较、位运算、`++/--`、下标、三元、条件或 `abs()`。除法采用缩放 Smith 算法，正确处理 NaN/Inf/零除数/溢出。布局按两个分量字段槽计算：`sizeof(complex[float32])`/`sizeof(complex[double])` 为 128 位（alignof 32/64），`sizeof(complex[long double])` 为 256 位（alignof 64）。支持局部/参数/返回、普通结构体字段、定长数组、堆 array/list/map 值、tuple/Option/Result、泛型、别名、namespace/using、fn/closure/接口聚合签名、指针/span、对象/归档/链接；类字段、union/@Packed、`static`、`const` 按既有聚合规则处理，无堆分配、无 GC、无对象头。默认 ZCP3/ZBIN 完整支持，`--legacy` 带定位诊断明确拒绝。
- `fixed[F]` 是有符号 64 位原始值的定点标量，F 是 0..31 的源文件整数字面量，表示 Q(63-F).F 二进制补码，`sizeof`/`alignof` 固定为 64 位。构造用 `fixed[F](expr)` 或 `(fixed[F])expr`，`fixed[F]::fromRaw(整数)` 直接给定原始值，`x.raw()` 取回原始 `long`。整数/无符号/char/boolean 转 fixed 按 `raw = 值 × 2^F` 取低 64 位回绕；float32/float/double/long double 转 fixed 先缩放再按最近偶数舍入，非有限或超出有符号 64 位范围沿用既有 ftoi 失败行为；不同 F 之间显式转换时升 F 左移回绕、降 F 按绝对值最近偶数舍入；转整数/char 向零截断，转 boolean 按 raw 非零，转浮点按目标精度缩放。同 F 运算支持 `+ - * /`、一元 `+/-`、复合赋值、`++/--`、`== != < <= > >=`（有符号原始值比较）；不同 F 或实数隐式混算、`%`、位运算与 `~` 定位拒绝。乘法先做精确 64×64→128 位乘积再按 F 最近偶数舍入，除法把 `|a| << F` 做 128÷64 长除法并按余数最近偶数舍入，结果带符号截断/回绕；除数原始值为 0 走既有 ZCP3 `sdiv by zero` 运行期故障/停机。支持 packed 字段、union 成员、span 元素、指针与指针算术、普通结构体字段、类字段、局部/参数/返回、集合值、定长数组、泛型、别名、namespace/using、fn/closure/接口签名与 static 局部，`const fixed` 明确拒绝。默认 ZCP3/ZBIN 完整支持，`--legacy` 带定位诊断明确拒绝。
- `vector[T, N]` 是连续 lane 的内联向量值类型，T 只接受 byte/boolean/short/ushort/int/uint/long/ulong/usize/isize/char/float32/float/double，N 是 2..16 的正整数整数字面量，其他 T 或 N 定位拒绝。构造用 `vector[T, N](e0, ..., eN-1)` 或单标量广播 `vector[T, N](scalar)`；lane 步长等于元素自然字节宽度（1/2/4/8），连续存放无 lane 间填充，整值按 64 位字补齐，`sizeof` 按位返回补齐跨度，`alignof` 为元素自然对齐。`v[i]` 支持读/写/复合赋值/`++/--`/`out`/`ref` 实参与 `&v[0]`，可交 `span[T](&v[0], N)` 和 `T*`；`length(v)` 折成 int 常量 N；负索引或越界是失败值 `code = 1`（try/@Fails 接住，未接住沿用失败链停机 `rax = -1`）。同 T,N 元素级支持 `+ - * /`（数值元素）、整数位运算 `& | ^ ~`、一元 `+/-`、复合赋值 `+= -= *= /=`，`== !=` 返回 boolean（全部 lane 相等为真，含 NaN lane 时相等为假、不等为真）；关系比较、`%`、移位、逻辑运算、与标量或不同 T/N 混算定位拒绝。支持按值复制、传参/返回、普通结构体字段、定长数组、堆 array/list/map 值、tuple/Option、泛型、别名、namespace/using、fn/closure/接口聚合签名；类字段、union/@Packed、static、const、span 元素、set/map 键、整值取址、`vector[T, N]*`、显式转换、条件/三元与 for-in 定位拒绝。默认 ZCP3/ZBIN 完整支持，`vector[int, N]`/`vector[uint, N]` 的二元 add/sub/mul/xor 使用已登记 ZCP3 `vector` 块指令（32 位 lane，模 2^32），其余按元素标量展开；`--legacy` 带定位诊断明确拒绝。回归见 `Toolchain/obr-complex.test.mjs`、`Toolchain/obr-fixed.test.mjs`、`Toolchain/obr-vector.test.mjs` 与矩阵 `complex_values` / `fixed_values` / `vector_values`。

## 出参 out / ref

```text
deRfun stat(string path, out long kind, out long size): long
deRfun bump(ref long total, long by): void
```

- 形参类型前写 `out` / `ref` 就是出参形参：`out` 是只写（调用前不必初始化，被调方负责写），
  `ref` 是读写（实参调用前必须已初始化）。多返回值 = 多个 `out`（状态返回 + 结果出参），不引入元组返回。
- **ABI 逐位等于 `long*` + `&x`**（传一个地址字）：`out T` / `ref T` 与 `T*` 同一参数槽，
  与存量 `long*` 函数互相调用——`&x` 交给 `T*` 形参、`*p` 当 out/ref 实参都走同一槽。
- 实参必须是可赋值左值：变量、字段、下标、`*指针`（与赋值左边同一形状）；
  字面量和表达式结果拒绝，编译失败「out/ref 形参的实参必须是可赋值左值」。
- `out` 形参名在被调方只能写：赋值目标（`x = v`、`x.字段 = v`）、`&x`、给 out/ref 形参当实参转发都可以；
  当值用（读出、按值传参、运算，或 `x[i]` / `*x` 取内容）编译失败「out 形参只能写，不能读」。
  `ref` 形参读写都行（含 `x += 1`、`x++` 读改写）。
- 修饰词进签名：`f(out long)`、`f(ref long)`、`f(long)` 是三个函数（重载决议、接口实现比对、
  `@Overwrite` 覆盖比对都按修饰词区分，`out` 与 `ref` 互不相同）；同一左值实参既配按值又配 out 的
  重载对倒按多义拒绝（编译失败「调用 f 有多个完全匹配」）。
- 出参类型可以是任意层指针（`out Node*` 让调用方传 `Node*` 变量、`out long**` 直接写调用方 `long**` 变量；`out long**` 现在也支持）。
- `out` / `ref` 只修饰参数类型（返回类型、字段、变量类型不带修饰词）；
  出参形参不能是 `void`；多层指针目标限制与普通指针一致（如 `out string**` 拒绝，见「多级指针（T** / T***）」）。
- out/ref 形参函数禁止内联（地址字 ABI 是调用约定的一部分，同结构体展平护栏）；
  `@Fails` + `out`：失败路径不写出参（值保持调用前），调用方不得依赖失败时的出参值。
  出参不是所有权绑定，与析构无交互。
- `out span[byte]` 可用（M-B 出参形态的启用点）：一个地址字指向调用方两字切片，被调方整值写回；
  `ref span[byte]` 还可以按元素读写。
- 指令头和编译器内建库的出参继续 `long*` + `&x`（同一 ABI，不用 out/ref）；
  `export` / `.zdll` 符号里 out/ref 修饰词与指针指向都进 mangling（`long*` 与 `string*` 不再是同一符号，改后需全库重编）。
- svc 服务的窗口槽用途按下表登记（新增服务必须登记）；
  多返回值经窗口槽的约定（如 `obr::proc::open` 的 fd@+192）保持不动、如实记录。

服务号 → 窗口槽用途（窗口 = 本核界限起点 home；位偏移，入 = 调用方写入、出 = 服务写回）：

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
| 91 | conline | — | +320 个数（正文 +131072，不含换行）。0 成功，8 没有更多输入，11 已有等待者；行未齐则不返回 |

窗口里不属 +128..+320 的既有约定：+0 / +64 归分配释放装入卸下（服务 2/3/12/13），
+384 / +448 / +576 / +640 归 stat 与 task 的时间戳与属组，+512 只给服务 26 回写字体路径，
+12288 附近是调用帧，+16384 请求路径（计数字符串），+131072 读写与目录项八位组区（相邻隔 8 位）。
+384 及以后归新服务顺序分配，编译器不管理、文档管理；N-3 的 74/75 用 +384 回实际读写格数，41–83 与 91 的槽用途已在上表登记，新增服务仍必须登记。


## 函数指针 fn(...)

```text
var[fn(long, long): long] cmp = &maxOf;
var[@Fails fn(long): long] risky = &guarded;
long r = cmp(3, 4);              // 间接调用（也支持 table[i](...) / obj.cb(...) / (*p)(...)）
deRfun apply(fn(long, long): long f, long a, long b): long
deRfun pick(long which): fn(long): long
```

- `fn(参数表): 返回` 是函数指针类型（`fn` 进关键字表）。参数表写类型（可带 `out`/`ref` 修饰词），
  返回写类型或 `void`。`@Fails fn(...)` 是可失败形。需要 `#VERSION 2`。
- **值 = 裸 64 位代码地址**：ZAP/链接映像里是函数标签的指令编号，原生映像里是位地址；
  不带对象头、不带闭包上下文、不分配。`&函数名` 取地址（对「& 只能取变量地址」开函数名例外；
  同名重载取址拒绝，导入函数与指令函数取址拒绝）。绑定方法 `&对象.方法` 产生新闭包类型 `closure(...)`，不是 `fn`；需要上下文的回调应显式用 `closure` 或结构体指针。
- 间接调用在调用点判空：空指针产生失败值（`code = 4`），走既有失败归宿链（最近的 try → `@Fails`
  传播 → 未接住终止 `rax = -code`）。不 halt、不另设停机；interface 表项的 -1 halt stub 不适用于 fn。
- 参数沿普通调用 ABI：ZCP3 的 r1..r8 传前 8 个参数字，第 9 字起写入 r63 以下 16 B 对齐的软件栈区，
  调用后恢复 r63；间接调用与直接调用共用这套编组，out/ref 地址字可以跨寄存器与栈边界，没有 interface 派发的 5 字上限。
  目标地址经暂存寄存器传入，不占参数槽。原生映像用 `fncall rN`（复用 `itable.call` 尾部的 `call rN`），链接映像展开成
  `place r7, 返回标号` + `jmp rN`，不加 CPU 指令。
- **失败性进签名**：`fn(...)` 默认不可失败，`@Fails fn(...)` 可失败。可失败 fn 可以指向不可失败函数
  （取过地址的函数在每条返回前把 r1 归零，失败通道恒为 0）；不可失败 fn 不能指向可失败函数
  （编译失败「可失败 fn 不能赋给不可失败 fn」）。签名（参数序列、返回类型、失败性、修饰词）
  参与赋值、实参、重载与 mangling；`&` 取 out/ref 形参函数的地址时修饰词保留在签名里。
- ZCP3 的 fn 签名除标量、指针/类/接口/枚举、`string`、集合引用、嵌套 fn 外，还支持按值 `struct`、
  `@Packed struct`、`union`、`span[T]` 参数与聚合返回。参数逐字展平并可跨 r8/栈边界，聚合返回以隐藏目的槽
  作为第一参数，调用结果可以立即接字段或下标；被调方修改按值参数不影响调用方副本。聚合名和 span 元素
  类型必须精确匹配，错误实参仍编译拒绝。legacy 后端没有这条编组路径，继续明确拒绝这些聚合 fn 签名。
- **与 interface 的分工**：静态表、比较器、裸回调（没有对象身份）用 fn，零对象开销；
  有对象身份的多态用 interface/itable。驱动 ops 表、系统调用分发表、排序比较器、UI 回调优先 fn。
- **跨映像限制**：函数指针值只在各自映像内部一致。导入/导出函数的签名面出现 fn、动态库与 PIE
  使用 fn，都编译拒绝；不要把它存进跨 `.zdll` 传递的对象。
- `fn` 值可以和 `null` 比较（`if (f == null)` 判断回调有没有接）；不能和整数互转；
  `array[fn(...)]` / `list[fn(...)]` / 字段 / 参数 / 返回值都可以（槽里就是一个地址字）。
- 不封死演进：旧 `fn` 继续是裸单字代码地址，闭包用新类型 `closure(...)` 承载两字（代码入口, 环境指针），两者不互转；`fncall` 与 `itable.call`
  共享 `call rN` 尾部，编码演进同源；失败性与 `out`/`ref` 同一套签名系统，泛型函数指针同路。

## 闭包 closure / lambda / 绑定方法

```text
var[closure(long, long): long] add = lambda(long x, long y): long { return x + y; };
@Fails closure(long): long risky = @Fails lambda(long x): long { throw fail.of(1L); };
closure(long): long bound = &counter.add;
```

- `closure(参数表): 返回` 是闭包类型（`closure` 进关键字表），返回可写 `void`，可带 `@Fails` 前缀；参数可带 `out`/`ref` 修饰词，嵌套闭包和泛型实参按类型文本规范化。需要 `#VERSION 2`，且只在 ZCP3/ZBIN 后端支持；`--legacy` 对闭包类型、`lambda` 和绑定方法都给出带文件:行号的明确拒绝「只在 ZCP3/ZBIN 后端支持」，不静默退回旧 `fn`。旧 `fn(...)` 的语法和单字裸代码地址 ABI 完全不变。
- **值 = 两字（代码入口 + 环境指针）**：闭包值本身 16 字节，`sizeof(closure(...))` 是 128 位、`alignof` 是 64 位；赋值、按值传参、返回、结构体字段、`array`/`list` 元素和 `map` 值都按两字值拷贝，函数调用把环境指针作为隐藏第一参数传入，聚合返回仍走隐藏目的槽；闭包可作局部变量、形参、返回值和结构体字段，不能作类字段（类字段是一字槽）、`static` 局部、三元结果、集合的键或 `packed`/`union` 成员；闭包之间不能比较，只能和 `null` 比较。
- **捕获规则**：`lambda(参数): 返回 { ... }` 隐式按值捕获函数体（含嵌套 lambda 体）引用到的外层局部变量、形参和 `this`（类方法里未限定的字段按 `this` 捕获）；捕获发生在**创建闭包那一刻**，值复制到堆上环境（`__zcp3_alloc`，无 GC，只增长）；外层之后改写变量不影响闭包。每次调用把环境里的捕获值读进本帧槽，调用内修改只在该次调用内可见，不回写外层变量、也不持久化到下次调用。捕获对象引用（类/接口引用、`string`、集合引用、`fn`、嵌套 `closure`）时复制引用本身；捕获结构体/union/`span`/闭包按值复制两字或多字。不能捕获 `out` 形参（「lambda 不能捕获 out 形参」）；跨帧逃逸的裸指针由用户保证生命周期。
- **绑定方法**：`&对象.方法` 生成 `closure(方法显式参数): 返回类型`（`@Fails` 方法保留失败性），捕获对象引用作为环境；后续调用修改对象字段会反映到原对象。方法按对象类型查类链或接口方法，同名重载不消歧时拒绝「绑定方法不能有多个同名重载」，找不到报对应错误；类/接口方法可带闭包参数和返回。
- **调用与失败**：闭包值调用 `f(...)`、字段/下标/`(*p)(...)` 与 `fn` 同形；空闭包（入口为 0，含未初始化变量或显式 `null`）调用产生失败值 `code = 4`，走 `try`/`@Fails`/未接住终止链；`@Fails closure(...)` 可接收不可失败 lambda（加宽），不可失败闭包不能接收可失败 lambda（「可失败 fn 不能赋给不可失败 fn（失败性不能收窄）」）。`closure` 值不能跨映像：导出/导入函数的签名面出现 `closure`、动态库和 `-pie` 使用闭包都拒绝；不要把它存进跨 `.zdll` 传递的对象。
- **泛型、类、接口、异步**：闭包类型文本和 lambda 体随泛型单态化替换，闭包可捕获泛型值；lambda/绑定方法可出现在类方法、接口派发和异步函数里，lambda 体不能写 `await`（「await 只能写在 async 函数里」），async 函数可以对闭包调用写 `await`。调试侧车把合成函数记为 `__obr_closure_N` 并保留源文件/行号。
- 回归正例 `Compiler/ObrCompiler/tests/closures.obr`，回归脚本 `Toolchain/obr-closure.test.mjs`。

## 枚举

```text
enum 名字 { 甲, 乙 = 4, 丙 }
enum 名字: long { 甲, 乙 = 3 }
```

- 原生枚举就是整数常量。不写底层类型时是 `int`，写成 `: long` 时是 `long`；也可写 `: ushort`、`: uint`、`: ulong`（`usize` 等价 `ulong`，`isize` 等价 `long`）。底层类型只能是 `int`、`long`、`ushort`、`uint`、`ulong`。
- 没写值时从 0 起，后一个是前一个加 1。`= 值` 是常量表达式：字面量、`名字::值`（其它枚举的值）、本枚举里更早的裸名值、`sizeof` / `offsetof` / `alignof`，以及它们的常量运算都可以写，也可以写负号。`int` 枚举不能直接写 `L` 后缀的 long 字面量或无符号字面量常量（`int 枚举不能写无符号常量`），也不能超出 `int`；无符号底层枚举按对应 16/32/64 位无符号范围检查（负值/越界分别报超出范围）。枚举值表达式不引用文件级 `const`（枚举在常量之前求值）；互相引用成环编译失败。
- 使用时写成 `名字::值`。它的类型是底层整数，同时带着这个枚举的名字。
- 同一个枚举可以互相赋值。枚举值可以赋给相同或更宽的整数。两个不同的枚举不能互相赋值。
- 目标类型是枚举时，不接受隐式整数。赋值、初值、函数实参、返回值、`switch` 的 case、集合元素都一样：写成这个枚举的 `名字::值`，或显式转换 `(枚举名)表达式`。`++` / `--` 和复合赋值写回的是运算结果，目标是枚举时同样拒绝。三元表达式的两个分支都是同一个枚举时，结果仍是这个枚举。`fail.of` 的状态是整数，整数和枚举值都可以传。
- `(枚举名)表达式` 按底层整数做显式转换，结果带着这个枚举的名字。`+` `-` `*` `&` 以及紧跟着的 `(` 仍是括号表达式，所以 `(x)+1` 和 `(f)(x)` 保持原样；`(Axis)3`、`(Axis)n` 是转换。同宽度的 `long` 枚举转换不增加指令。
- 这些常量在编译期收成立即数，不分配对象，也不增加 CPU 指令。

## 类

```text
class 基类 { 类型 字段; deRfun 方法(): 返回 { } }
class 派生 : 基类 { }
```

- 字段每个 64 位。基类字段从偏移 0 排，派生字段接在后面。派生对象可以按基类的字段位置来读。
- 方法的第一个参数是隐式的 `this`。方法里的字段名就是 `this` 的字段。方法里未限定的调用会补上 `this`，并先找 `当前类::名字`，再沿基类找。
- `对象.字段` 读写字段。`对象.方法()` 把对象当作第一个参数。调用按变量声明的类型选定，再往基类找。
- `@Overwrite` 写在派生类方法前，声明覆盖基类同签名方法。基类链上必须有同签名的方法（参数类型序列、返回类型完全一致，含指针指向），否则编译失败「覆盖签名不一致」或「没有可覆盖的方法」；`@Overwrite` 需要 `#VERSION 2`，只能写在类方法前。方法槽里有一个 `@Overwrite`，解析到这个槽的调用（含方法内裸调用、具体类型调用）就按对象头 class ID 走方法表派发，进最深的覆盖实现；一个覆盖都没有的槽保持静态直呼，没有虚函数表的开销。同槽同签名的未标注方法按最近实现进表（C++ 虚函数语义），不标注本身不报错。
- `@Destruct` 标注析构方法：零参、`: void`、每类至多一个，不能同时 `@Overwrite`，不能写在构造上，需要 `#VERSION 2`。析构绑定**所有权**：只有用 `new` 直接初始化的类变量才是所有者，所有权绑定**构造出来的那只对象**（变量后来被重赋值不转移所有权，原对象仍在作用域尽头析构）；在作用域退出和 `return` 时按 LIFO 析构（同作用域按声明逆序；`break` / `continue` 跳出作用域前也析构；**循环体是每轮的作用域**——体里的所有权变量每轮构造、每轮析构）；参数、别名、集合元素不析构（引用语义下别名析构会重复跑）。基类析构自动链：派生析构跑完（含提前 `return`）后自动跑基类析构（派生先、基类后），析构体里自己调基类析构会编译失败「析构不能自己调用基类析构」。析构按对象头 class ID 动态派发：基类引用装着带析构的派生对象时，跑派生析构再自动链基类。带析构变量的函数里不能写 `goto`（会跳过析构）。没有析构的类型零代码、零变化。**任务被放弃**（`await` 挂起后不再继续）时，已构造的所有权对象也按 LIFO 析构：编译进映像的记录链 + 清扫入口 `__dtor_sweep`（清扫后正常任务退出）负责这条路径，运行时只需在放弃任务时把恢复 PC 换到该入口（不占任务结构）。
- **可见性与 friend**：`public` / `private` 扩展到类/结构体成员，**缺省 public**（存量行为不变）。`private` 做真实访问检查：只有声明类自己的方法能碰；另一种类型要碰必须有授权——`@Friend(类名[, 类名...])` 写在类声明前（授权整类）或成员前（授权该成员），被列出的类的方法可以访问对应私有成员。未授权访问编译失败「访问私有成员 类::成员」（含派生类碰基类 private、别的模块的自由函数碰 private、private 构造的外部 `new`）。M-J 起自由函数获得**模块身份**：同模块的自由函数可以访问本模块类型的 private 成员（`vis-freefunc.obr`；Plan 2 的 `bad-vis-freefunc` 反例转正）；类方法仍按类身份检查。顶层 `public` / `private` 同样成立（函数/常量/类型，缺省 public）：`.mr` 的 private 声明不导出给导入方，`.obr` 的 private 声明只在本模块可用；`private` 函数不能 `export`。friend 不继承；`@Friend` 列出的必须是类。
- **失败值**（`#VERSION 2`）：`fail` 是内置的普通引用对象，字段 `code: long`、`cause: fail`（原因链）、`note: string`；`fail.of(状态)` / `fail.of(状态, 备注)` 构造，同名局部变量可以遮蔽它。`@Fails` 标注可失败函数（不能标在析构上；接口方法和构造都可以标——接口实现的失败性必须与接口一致，基类构造可失败时派生构造也要标 `@Fails`）。`throw 失败值;`、`try { ... } catch (fail e) { ... }`、`f(...)?` 三个写法都降级为普通 Obr 的早退和 goto。失败的归宿按顺序：最近的 `try` → 跳 `catch` 并绑定（**catch 原样得到失败值**）；`@Fails` 函数 → 沿返回通道传给调用方，跨出本帧时包装一层原因（`code` 沿用、`cause` 指向子失败——沿调用叠原因，`throw` 的失败值原样出本帧）；都没有 → **未接住的失败**：终止，`rax = -状态`。`f()?` 写 `?` 的位置必须有归宿，否则编译失败「失败没有归宿」；`?` 前必须是可失败的操作（含可失败构造的 `new`）。`?` 后面紧跟 `;` `)` `]` `,` `}` `:` 时是失败传播，其它情况是三元 `? :`——表达式中间写传播要加括号：`(f()?) + 1`。失败穿过 `await`（失败值随返回值通道走）。析构在失败路径照跑（跳 catch 前析构被跳过的作用域，向上传播前析构全部帧）。
- **构造失败的语义与析构一致**：可失败构造（`@Fails`）失败时，销毁**已建成的基类链**（派生层自己不析构——对象没建完），再按失败归宿传播；构造里 `try` 接住并继续的，建造照常完成、正常析构链照跑。
- **容器错误是同一种失败**（版本 2）：下标越界 `code = 1`、空列表 `pop` `code = 2`、映射缺键（`get` 与 `m[k]`）`code = 3`；接住后不再停机，未接住按上面的规则终止。除零、地址错误仍停机。字符串下标和 `字符串.sub` 越界同一条路：版本 2 接住时是失败值 code 1，没接住停机且 `rax` 为 -1；版本 1 越界停机。版本 1 的集合行为不变（出错停机）。
- **引用比较**：类引用/接口引用的 `==` / `!=` 是引用相等，可以和 `null` 比较（同一类型名的两个引用才能互相比较）。`string` 不走引用相等，按标量内容比较。
- **泛型**（单态化）：`class Name[T, U] { ... }`、`deRfun name[T, U](...): ret`（顶层函数与**类方法**都可以带类型参数），实例化写 `Name[int]`、`new Name[int](...)`、`name[int](...)`（类型实参显式给出；方法写 `对象.f[int](...)`）；基类也可以是实例 `class Sub : Base[int]`。**泛型接口**：`interface I[T] { ... }`，实现写 `class C implements I[int]`，泛型类可以实现 `class Cell[T] implements I[T]`。每个实参组合生成一份独立实例（字段、方法、方法体里的 `T` 全部按实参替换），实例就是普通类/函数/接口——重载、虚派发、失败值、可见性检查全部照常。泛型函数递归调用自己要写 `name[T](...)`。类型实参可以嵌套（`Pair[int, Pair[int, int]]`）和包含集合（`Stack[array[int]]`）。**约束**：`T : 基类`（或接口）写在类型参数里（`deRfun f[T : Animal](...)`），实参必须是该类/接口或其派生/实现，不满足编译失败「泛型实参不满足约束」。限制：接口方法不能自带类型参数；同名方法的类型实参按参数个数匹配。
- 派生类引用可以直接当基类引用用：赋值、返回、实参、集合元素都不用写转换。反过来（拿基类引用取回派生对象）必须写 `(派生类*)引用`，运行时按对象头 class ID 检查，检查失败停机、`rax` 是 -1。
- `new 类名(参数)` 在堆上分配，把全部字段清零，然后调用同名构造 `类名::类名`。没有构造时只能写 `new 类名()`。参数对不上则编译失败。
- 构造链：派生构造的第一条语句可以写 `基类(参数)` 显式链式调用**直接基类**的构造；写在别的位置（「基类构造必须是派生构造的第一条语句」）或调用祖父构造（「构造链只能调用直接基类的构造」）都编译失败。漏写时按明确规则自动调用基类的**无参构造**（沿链逐级，先基类后自己）；基类有构造但没有无参构造时编译失败「派生构造没有调用基类构造，基类也没有无参构造」。类没有自己的构造时 `new` 只分配清零，不跑构造链。构造不能被覆盖：`@Overwrite` 写在构造上，或方法覆盖了基类构造，都编译失败。
- `class C : A, B` 拒绝。多个基类不能同时从偏移 0 开始。继承成环、缺少基类、与基类字段同名，都拒绝。

## 模块与包（M-J）

模块名仍是 `import` 写下的点分名。`import 名字;` 先在各输入 `.obr` 的目录、每个 `-I` 目录、编译器旁 `lib/`（及上一级 `lib/`）找平铺 `名字.mr`；名字里有点再找点映射，点换成目录分隔符（`obr.fs.file` → `obr/fs/file.mr`，`pkg.greeting` → `pkg/greeting.mr`）。官方库是第二层组目录，`lib/obr/` 根上没有模块文件。模块名是 `obr.<组>.<模块>`，`import` 不写 `.mr`。`obr.fs.file` 的头文件是 `lib/obr/fs/file.mr`，函数体在旁边的 `lib/obr/fs/file.obr`，清单跟着头文件。平铺 `名字.mr` 与点映射同时存在，或不同目录各有一份不同文件，报「模块名对应了两个头文件」。`import lib.a` 在没有平铺 `lib.a.mr` 时解析 `lib/a.mr`。`import obr.sys` 仍解析平铺 `obr.sys.mr`，`ZerOS-PRO/Resource/User/obr.sys.mr` 继续能被找到。运行时装 `/lib/模块名.zdll` 的规则不变。清单里的 `zdll` 在完整编译后留下相对路径，不改这条装载规则。只读清单见「模块解析与只读清单」。`.mr` 可 `import` 其它头（传递闭包复用声明），也可写转发声明（`deRfun ...;`，实现在同签名 `.obr`）；`.mr` 的 `namespace`/`using` 只按文件作用域解析并参与既有签名匹配；单名 `using`/`using namespace` 不导出给导入方，但类型别名 `using X = Type;` 随头文件对导入方可见（`.obr` 的别名仍只在声明文件内可见），两处按规范化目标类型做签名匹配。顶层 `public` / `private` 覆盖函数/常量/类型，缺省 public；private 是模块可见性（实现文件与头同目录同名时取头文件名，其余 `.obr` 用文件名），导入方看不到 private 函数/常量/类型。符号稳定承诺：全限定名 `::`→`_`、重载 `__` 后缀（参数文本含 out/ref 与指针指向、闭包签名）、最长 64 字符。`import 模块 @ "约束";` 是最小版本化导入入口（旧 `import 模块;` 等价无约束）；约束支持 `*`、精确版本、比较运算、`^`、`~` 和逗号合取。清单可声明 `version`、`abi`、`depends`/`requires`；多个 `-I` 目录的候选按最高满足约束版本确定性选择，冲突、歧义、缺失依赖和清单依赖成环都明确拒绝。`.zdll` 旁的 `<库>.obrmeta` 侧车记录模块/版本/ABI，编译器和链接器侧检查不匹配；运行时装载路径不改。`#LINK` 仍是无 `#LINK` 全见、有则按 `/文件名.obr` / `/` 收窄的白名单，按调用方文件名匹配；内核互指白名单原样。

`import obr.<组>.*;` 等于把该组下一层的全部直接子模块各写一次 `import`，按模块名排序。只取搜索路径里 `obr/<组>/` 目录中的 `*.mr`，模块名是 `obr.<组>` 加上文件主名。子目录里的更深头文件留在原处，不进入这次 import。这一层没有 `*.mr` 时报「星号导入没有子模块」。源码库的函数体仍按现有清单并进链接。动态库仍由调用方写 `#DYN`，函数体不链进程序。星号只写在模块名末尾。`import obr.*.b;` 报「星号不能出现在模块名中间」。`import *;` 报「不能写成 import *;」。同一个子模块被点名 `import` 和星号各带一次时，只算一次。用户写的 `import` 不带 `.mr`。正例是 `examples/lib-form/use-stat.obr` 的 `import obr.stat.*;`，只展开 `lib/obr/stat/` 里的直接头文件。同目录 `obr/stat/nest/` 里的头不进入这次 import。每个库模块提供什么见 `Documents/Skills/ObrLibrary/SKILL.md`。本技能不罗列库函数。

## float32 与 long double（真 IEEE binary32 / binary128）

- 类型语法：`float32` 是单记号类型名；`long double` 是两个记号组成的一个类型名，规范文本和 mangle 都写 `long double`。字面量后缀 `F32`/`f32` 是 `float32`，`LD`/`ld` 是 `long double`；不带后缀的浮点仍按既有 `float`/`double`（binary64）处理。十进制字面量支持十进制文本与科学计数法 `e/E`，解析和 `const` 折叠使用真实目标精度并最近偶数舍入。
- 两种类型只在默认 ZCP3/ZBIN 后端支持，`--legacy` 对类型、字面量和函数签名明确编译失败并带诊断。它们支持类型别名、`const` 标量与结构体常量、重载、泛型函数/类、`namespace`/`using`、接口、函数指针 `fn(...)`、闭包、调试侧车、`sizeof`/`alignof`/`offsetof`、显式转换 `(float32)`/`(long double)`、算术四则、比较、复合赋值、`++`/`--`、一元正负号与逻辑非、三元表达式、参数/返回值、局部变量、结构体、`@Packed` 结构体、union、数组、列表、`span`、指针、`set` 和 `map` 值。普通结构体里的 `float32` 字段占 1 个 64 位槽，`long double` 字段占 2 个槽并在类字段中明确拒绝。`map` 只支持 `float32` 键，`set` 不接受 `long double`，`map` 的键不接受 `long double`，`static long double` 和 `volatile long double*` 不支持；`long double` 的 map 值、数组、列表、`span` 和结构体成员按值 16 字节完整复制。
- 提升顺序固定为 `long double > double > float > float32 > long > int`（无符号仍只与无符号混合）。赋值、参数、返回和显式转换按目标类型归一：`float32` 值只保留低 32 位 IEEE 位型且高 32 位清零，`long double` 是 binary128 128 位位型，低字在前、高字在后。`float32` 的 `sizeof` 为 32 位，`alignof` 为 32 位，packed 字段宽 32 位，`span[float32]` 与 `float32*` 步长 4 字节，普通局部/参数仍占 64 位槽。`long double` 的 `sizeof` 为 128 位，二字的 Obr 值规则让 `alignof` 为 64 位，packed 字段宽 128 位，`span[long double]` 与 `long double*` 步长 16 字节，参数占两个 64 位字，返回走隐藏目的槽 ABI。
- 运算语义按 IEEE 754 binary32 / binary128：最近偶数舍入，保留次正规数和有符号零。NaN 结果规范为 binary32 `0x7fc00000`、binary128 `0x7fff8000000000000000000000000000`。比较有序，NaN 使 `==`/`<`/`<=` 为假，`!=` 由 `!eq` 得到真。浮点除零按 IEEE 754 得到 INF 或 NaN，不陷入。浮点向有符号整数转换向零截断，NaN/非有限为运行时 INVALID，越界为 OVERFLOW。向无符号整数转换拒绝负数、NaN/非有限和越界（运行时 OVERFLOW/INVALID），正值按无符号结果归一。
- 明确限制：`float32`/`long double` 的 `%` 和 `**` 编译期拒绝（未实现 fmod/fpow）。`switch` 的 `case` 常量仍要求整数常量，所以浮点 case 不支持。`map` 下标仍只支持 `=`；ZCP3 的 `span` 下标支持复合赋值和 `++`/`--`（legacy 的 `span` 下标复合赋值仍明确拒绝）。`@Packed` 结构体的常量聚合字面量沿用既有拒绝规则，运行时字段赋值可用。ZCP3 扩展指令 `f32op`（opcode 54，子操作 0..12）和 `f128op`（opcode 55，子操作 0..14）是唯一执行面，详见 `Documents/Protocol/PhysicalHardware/Cpu/ZCP3.md` 与 `Toolchain/obr-float-types.test.mjs`。

## 布局常量

`sizeof(T)`、`offsetof(T, 字段名)`、`alignof(T)` 是编译期内建调用（不是函数，没有函数体，也不新增 CPU 指令）。类型实参走类型语法：`long`、`Pair`、`Pair*`、`array[long]` 都行；`offsetof` 的第二参是字段名标识符，不是表达式。三个名字保留给编译期内建，用户函数和常量不得同名（同名编译失败）；因参数是类型不是表达式，普通调用形态本就无法解析，不做可遮蔽设计。求值在 Sema 期折成 `long` 编译期常量：普通表达式、`const` 初值、`case` 标签、枚举值、聚合字面量里是同一结果，零运行时、不占槽、不增指令，ABI 零变化。单位是位（bit），与手算布局字面量（`home + 128`、任务步长 1216）同一尺，可直接替换这些手算值。

- `sizeof(T)` 是**存储跨度（槽粒度）**：标量、指针、字符串引用、集合引用、接口引用都是一槽 64 位（例外：`sizeof(float32)=32`、`sizeof(long double)=128`）；`struct` 是字段数×64（嵌套就地展开）；`class` 是（对象头 + 字段数）×64，即 `new` 的分配跨度、含对象头——`#VERSION 2` 有 1 字头、`#VERSION 1` 无头，跨版本 sizeof 不同。`@Packed` 结构体是各字段宽度和上取整到 8 位（位），union 是成员 sizeof 最大值。字符串和集合的内容/容量跨度是运行时值，不归 sizeof。`sizeof(void)`、`类名*`、`接口*` 这类非法形态编译失败。
- `offsetof(T, 字段名)` 是字段的**位偏移**，T 限 struct/union/class，class 的偏移含对象头（`#VERSION 2` 首字段是 64），union 的成员全是 0。只接受直接字段名；嵌套用两级相加 `offsetof(Outer, 内嵌) + offsetof(内嵌, 字段)`，没有路径语法。字段不存在编译失败。
- `alignof(T)` 是值在八位组区的**自然宽度/对齐（位）**：`byte` 8、`short` 16、`int` 32、`char` 32、`boolean` 8、`ushort` 16、`uint` 32、`long`/`ulong`/`float`/`double`/指针/引用 64、`float32` 32、`long double` 64；struct/class 是各字段 alignof 的最大值，`@Packed` 结构体恒 8，union 是成员最大值；枚举是底层整数的宽度（`int` 32、`long` 64、`ushort` 16、`uint` 32、`ulong` 64）。
- **sizeof 是槽跨度（byte 的 sizeof=64），alignof 是值自然宽度（byte 的 alignof=8）**——两者之别就是「槽密度 vs 八位组区」之别：变量、字段、集合元素按槽占位用 sizeof；raw 八位组区（协议头、描述符、NAS 帧、字符串码点区）的布局与步长用 alignof。
- 泛型模板里写 `sizeof(T)` / `alignof(T)` / `offsetof(T, 字段名)`（含 `T*`）：单态化文本替换后按实例布局求值，同一 sizeof 按实参出不同结果；没实例化的类型参数是编译失败。

## 调用链与异步

`@Callfun(文件.obr)` 写在函数前面，只允许列出的源文件调用。`@Callfun(*)` 与不写一样，谁都能调。`@Callfun(!*)` 禁止用户代码调用。失败信息是「调用被 @Callfun 禁止」或「调用链不允许」。

`async deRfun` 里才能写 `await 调用()`。`await` 的操作数必须是调用。调用完成后发出已有的 `yield`：这颗核心停在下一条，停止原因是 1，寄存器和栈都留着，返回值仍在 `r0`。监督核按时间片规则再调度它。同一核心上若还有一份就绪任务，可以先换上那一份。被调用的函数里如果再 `await`，就停在那一层，外层帧还在栈上；恢复后从那一层接着做，做完再回到这次 `await` 的下一条。`svc` 会先以停止原因 2 停住，回复之后才执行这次 `yield`。

## 指令头

`gpu.mr`、`memory.mr` 以及主板上的头文件里，与指令表同名同参的声明收成一条已有 ZAP，不建栈帧，也不能再写函数体。名字相同但参数个数或返回类型不同的仍是普通函数，可以写函数体。`bulk(long port, long address, long count): long` 收成 `fill r0, r1, r2, r3`，把扩展口上已经准备好的应答一次写到位元线。函数名不用 `fill`，避免和画面填充重名。`carry(long port, long handle, long offset, long address, long count): long` 收成 `carry r0, r1, r2, r3, r4, r5`，按句柄和 u64 偏移一次读完至多 536870912 个八位组（ZNP2 CARRY；读回直接写位元线，不经 JSON/Base64）。`write64` 用 16 B 头 + 正文按约 1 MiB 请求窗写入；`listAt` 用 22 B 请求头/25 B 应答头 + 31 B 记录头在调用方 raw 内存分页目录，snapshot/cursor/next/total 都是 u64。`offer(long port, long request, long length, long reply, long limit): long` 收成 `offer r0, r1, r2, r3, r4, r5`，把请求八位组交给扩展口，应答写到 `reply`。成功时返回写入个数。请求的含义由该口的领域协议规定。除 `memory::loadFloat64` 返回 `double`、`memory::storeFloat64` 的第一个参数是 `double`、`gpu::accel` 的后四个参数是 `double`、`inbox(long* word): long` 以外，这些参数是 `long`。`gpu::accel(long op, double a, double b, double c, double d): long` 收成 `gpu.accel r6, r0, r1, r2, r3, r4`，再把 `r6` 拷回 `r0`。`gpu::character(long x, long y, long code, long foreground, long background): void` 收成 `gpu.character r0, r1, r2, r3, r4`，直接改帧上的 8×8 字形，不进节点树。`op` 是整数操作码，四个 `double` 按二进制 64 位型传入。`memory::move(long to, long from, long count): long` 收成 `move r0, r1, r2, r3`。它把源位地址上的 `count` 个八位组搬到目标位地址，相邻八位组相隔 8 位。`count` 为 0 时返回 0，不访问存储。`count` 为负或大于 268435456 时返回 -22，不写存储。其余情况一条指令搬完给出的个数并返回这个个数，搬完就停在下一条，可以回到调度。任意 Obr 程序调用这个声明，或在 `__zap__` 里写 `move`，都能发出这条指令。`memory::spread(long cells, long attrs, long src, long attr, long count): long` 收成 `spread r0, r1, r2, r3, r4, r5`。每个源八位组写成格子位地址上的 32 位，同一个属性值写成属性位地址上的 64 位。格子步长 32 位，属性步长 64 位，源步长 8 位。`count` 为 0 返回 0。为负或大于 268435456 返回 -22，并且不写存储。正数一条指令做完并返回个数。任意 Obr 程序调用这个声明，或在 `__zap__` 里写 `spread`，都能发出这条指令。`memory::move(long to, long from, long count): long` 收成 `move r0, r1, r2, r3`。它把源位地址上的 `count` 个八位组搬到目标位地址，相邻八位组相隔 8 位。`count` 为 0 时返回 0，不访问存储。`count` 为负或大于 268435456 时返回 -22，不写存储。其余情况一条指令搬完给出的个数并返回这个个数，搬完就停在下一条，可以回到调度。任意 Obr 程序调用这个声明，或在 `__zap__` 里写 `move`，都能发出这条指令。`memory::spread(long cells, long attrs, long src, long attr, long count): long` 收成 `spread r0, r1, r2, r3, r4, r5`。每个源八位组写成格子位地址上的 32 位，同一个属性值写成属性位地址上的 64 位。格子步长 32 位，属性步长 64 位，源步长 8 位。`count` 为 0 返回 0。为负或大于 268435456 返回 -22，并且不写存储。正数一条指令做完并返回个数。任意 Obr 程序调用这个声明，或在 `__zap__` 里写 `spread`，都能发出这条指令。`memory::repeat(long to, long value, long count): long` 收成 `repeat r0, r1, r2, r3`。它把 `value` 的低 8 位写到 `to` 起的 `count` 个八位组，相邻八位组相隔 8 位。`count` 为 0 返回 0。为负或大于 268435456 返回 -22，并且不写存储。正数一条指令写完并返回个数。`memory::span(long address, long count, long low, long high): long` 收成 `span r0, r1, r2, r3, r4`。从 `address` 起数连续落在 `low` 到 `high` 闭区间里的八位组，最多 `count` 个，返回这个个数，不改存储。`low` 或 `high` 不在 0 到 255，或 `count` 为负、大于 268435456，返回 -22。`low` 大于 `high`，或 `count` 为 0，返回 0。任意 Obr 程序调用这两个声明，或在 `__zap__` 里写 `repeat`、`span`，都能发出对应指令。`memory::sum16(long address, long count, long seed): long` 收成 `sum16 r0, r1, r2, r3`；语义见 `memory.mr`（RFC1071 单补码 16 位累加器，大端 16 位字，返回折叠后的 0..65535，非法个数返回 -22，地址未按 8 位对齐或越界时停机）。`__zap__` 里还可以写三条按 64 位字成块算的指令，客程序直接写，编译器原样发出，不留给编译器私用。字与字相隔 64 位，地址按 8 位对齐。`prod r结果, r目的, r左, r右, r字数` 做学校乘法：字数 n 为 1 到 32 时，目的写下 2n 个字，第 k 个字是所有 i+j=k 的低 64 位乘积之和。`mac r结果, r目的, r标量, r源, r字数` 把标量与源的低 64 位乘积加进目的，字数 1 到 4096。`wxor r结果, r目的, r源, r字数` 按字把源异或进目的，字数同样 1 到 4096。字数为 0 时结果是 0，不写存储。字数为负或超过上限时结果是 -22，不写存储。地址没对齐或越出窗口就停机，结果寄存器保持原值。一条指令做完这一段再停在下一条，可以回到调度。不要为 Obr 增加只给编译器使用的 CPU 指令。新指令必须是通用的 ZCP1 指令。

## 产出

默认 `obrc`/`obrld`/`obrar` 走 ZCP3/ZBIN 后端（`-o 程序` 写 ZBIN 可执行/共享/驱动/对象/归档；`--legacy` 切回下述旧 ZAP/ZPB1/ZNB1/ZLO1/ZLA1 链路）。旧链路的 `-o 程序` 只写无扩展名二进制，CPU 直接解码。`-zap` 才在旁边写 `程序.zap`，是同一段程序的文本，用来对照调试。`-o` 以 `.zap` 结尾时，二进制写在去掉这个后缀的路径上。没有导出、导入，也没有 `-pie` 时，若展开后的每一行都能编成已登记的原生指令，二进制是原生指令映像，魔数 `5A 4E 42 31`，代码从第 12 个八位组起。文本寄存器 `r0` 至 `r7` 编成 `rax`、`rdi`、`rsi`、`rdx`、`rcx`、`r8`、`r9`、`r10`。返回值在 `rax`。前六个整数参数依次在 `rdi`、`rsi`、`rdx`、`rcx`、`r8`、`r9`，第 7 个起在软件栈。`rbx`、`rbp`、`r12` 至 `r15` 不分配。`call` 时 `rsp` 按 16 个八位组对齐，没有红色区。`*(long*)(基址 + 变址 * 步长)` 在步长是 8、16、32 或 64 位时收成一条带比例的访存；基址仍是位地址，低 3 位不是 0 时停机。有一行编不了，仍是版本 1 的原来映像，字节正好到最后一条指令。原来的映像和版本 3 不收带比例的访存，编译器改用普通 `ldi`/`sti`，不因此中止编译。动态库、带 `#DYN` 导入的程序，或 `-pie` 的程序，是版本 3。文件头 16 个八位组，第 12 个起的 4 个八位组是指令区字节数，链接目录紧跟这些指令，魔数仍是 `5A 50 42 31`。版本 2 没有这个长度，目录仍在逐条指令之后，已有的版本 2 映像还能装入。二进制在写入前展开标号和 `call`。沙盒仍只接受 ZAP 文本。

`obrc -debug` 在程序二进制旁边再写一份对照表。二进制和没有 `-debug` 时逐字节相同，版本也不变。CPU 不读对照表。`-zap` 仍然只写助记符，不把对照写进 `.zap`。这不是 Obr 语法，也不是新的 CPU 指令。

文件名是二进制路径加上 `.debug`。`-o Bios` 得到 `Bios` 和 `Bios.debug`。`-o program.zap` 时二进制是 `program`，对照表是 `program.debug`。

对照表是 UTF-8 文本，每一行以 LF 结束。原来的映像第一行是 `obr-debug 1`。原生映像第一行是 `obr-debug 2`，第一列改成该条指令的起始位地址，按映像放在位地址 0 计算，含 12 个八位组的文件头。后面每条最终指令一行，四个字段用一个制表符分开：

```text
指令编号	源文件	行号	函数名
```

`obr-debug 1` 的第一列从 0 起，和 CPU 取指用的编号相同。`obr-debug 2` 的第一列是起始位地址，不是这个编号。标号不算指令。`call` 展开成 `link`，`ret` 展开成 `jmp`，各算一条。一行 `chars` 展开出的多条指令共用这一行的位置。源文件是交给 obrc 的路径。行号从 1 起。函数名是 `main` 或 `名字::方法`。展开进调用处的函数，指令仍记下那个函数自己的文件、行号和名字。`main` 外面的启动指令没有语句，行号是 0，源文件和函数名留空。函数入口的建帧和结尾补上的拆帧记下这个函数的文件和名字，行号用 `deRfun` 那一行。运行时例程同样没有源行。空字段留空，不要写成占位词。源文件和函数名里没有制表符，也没有换行。

## defer / assert / panic（M-H）

```text
defer close(fd);                 // 调用形态
defer owner = null;              // 赋值形态
assert n > 0;                    // 无消息
assert n == 4, "n 应该是 4";     // 带消息；括号形 assert (n == 4, "…"); 同义
panic("配置缺失");               // 不可恢复停机
```

- `defer 表达式;` 执行到这一句时把**合成记录**压进与 `@Destruct` 所有权对象**同一条**析构记录栈
  （任务私有窗口的链根）。四个出口共用、同一 LIFO 序（后注册先执行）：作用域退出、`return`、
  失败传播（跳 `catch` / 沿 `@Fails` 返回前）、放弃清扫（`__dtor_sweep`）。
- defer 与对象析构按**注册顺序**自然交错，不另设优先级：后注册的先执行，两者穿插成一条逆序链。
- 表达式只能是函数调用或赋值；声明、控制语句、字面量都在编译期拒绝。
- **循环体是每轮的作用域**：体里的 defer 每轮登记、每轮执行（`continue` / `break` 跳出前照跑）。
  没执行到 defer 语句的那一轮不补跑（运行时 armed 标志；`switch` 分支同理）。
- 表达式在**出口**执行（不是登记时求值）：引用变量的值是出口时的值。
- defer 表达式里不能写 `?`，也不能有可失败操作（失败值在放弃清扫路径没有归宿）。
- 带 defer 的函数**不能写 `goto`**（与带析构变量的函数同一条禁令）、**不能内联**。
- 任务被放弃时（reap 钩子把恢复 PC 换到 `__dtor_sweep`），记录链按 LIFO 走：对象记录调析构、
  defer 记录调**清扫桩**（在登记它那一帧的帧基址上重放表达式）。不占任务结构 19 字。
- `assert 表达式 [, "消息"];`：条件为假 = `panic`，诊断带 `文件名:行号`。
  **assert 不剔除**：恒真的 assert 也照常发运行时检查（它是显式写的检查，不是调试开关的零开销面）。
  条件是常量假（纯字面量可折）编译期就报错，不进二进制；消息必须是字符串字面量。
- `panic("消息");`：**不可恢复停机**——消息连同 `文件名:行号` 写描述符 2，然后停机。
  **退出码按两条口径**：guest（`-pie` 映像，build-guest 给每个用户程序（含 `/bin`）的标记）
  按服务 28 交出**退出码 255**（= -1 的八位组口径；核上的普通 halt 被调度固定成 0，表达不了
  非 0 退出）；裸映像/纯 CPU 仿真（没有内核）halt 后 **`rax = -1`**，内核自身（`-slot 2`，
  自己就是服务分发）同属这一类。
  panic 不返回：defer 与析构都不跑（「不可恢复」的定义）。实参必须是字符串字面量。
  文件名与消息进单元静态串表（同 `const string`），运行时不读 `.debug` 对照表。
- **边界**：可恢复 = 失败值（`?` / `try` / `throw` 可接，未接住终止 `rax = -code`）；不可恢复 =
  panic / halt（裸映像 `rax = -1`，guest 退出码 255），与除零、地址错误同类（下一节的表）。
- 动态库里不写 panic / assert（消息串表只在程序入口初始化，编译拒绝）。

## volatile 指针与原子访问

```text
volatile long* cell = (volatile long*)5952;
*cell = 1L;
long seen = *cell;
```

- `volatile T*` 是指向 volatile 的指针，经 `*p` 的每一次读写都是 volatile 访问，编译器承诺逐条真实发出。
  点类型只接受单字标量（byte/short/int/long/float/double/float32/boolean/char；long double 不支持 volatile 指针），`volatile` 只能修饰指针类型，
  写成 `volatile T*`（`volatile long x`、`volatile string*` 这类形态编译失败）。
- **转换规则**：volatile 指针与普通指针不能隐式互转——赋值、初值、实参、返回都编译失败
  「volatile 指针和普通指针不能隐式互转，要显式转换」；同点类型写显式转换才放行
  （`(volatile long*)p`、`(long*)vp`、`(volatile long**)vpp`）；涉及 volatile 指针的转换只在同点类型之间放行，无关指针不能互转。
  多层 `volatile T**`/`volatile T***` 沿解引用链逐层按 volatile 访问（保守不丢 volatile），
  规则见「多级指针（T** / T***）」。
- **Peephole 对 volatile 面全关**：重复 load 合并、常量匹配删读、store→load 转发、常量指针折叠
  这四个危险优化对 volatile 访问全部屏蔽（volatile 访问以 `vld.` / `vst.` 未登记助记符面发射，
  编码与 `ldi.` / `sti.` 相同；窥孔按未知助记符全屏蔽，多条 volatile 访问逐条保留，内联展开不跨 volatile 合并）。
- 窥孔没有重排器（只删或原位替换、从不交换顺序），「不可重排」今天已成立；将来若加重排器，volatile 面是硬约束。
- **双轨**：源码层 volatile 是语义（每条访问真实发出、不合并、不转发、不折叠）；
  `touchesSharedFirmware` 与 NativeCore 魔法地址的硬件白名单是仿真内部保险，两层都在、不互相替代。
- `import obr.sys.atomic;` 之后可以调用 `obr::atomic` 的 `load(p, 序)`、`store(p, 值, 序)`、
  `cas(p, 期望, 新值, 序)`、`fetchAdd(p, 增量, 序)`。地址参数必须是 `volatile long*`；
  常量位址必须 64 位对齐（非对齐编译失败「原子地址必须 64 位对齐」）；`cas` / `fetchAdd` 返回旧值。
- **load / store** 的函数体在编译器旁 `lib/obr/sys/atomic.obr`，完整编译时由同目录清单并进链接。
  客程序能写出同一份：`load` 是 `return *p`，`store` 是 `*p = value`。
  调用处按这份函数体展开成 `vld.64` / `vst.64`（与任何 `*(volatile long*)` 相同），
  不求值内存序，序不进指令。不再用只藏在编译器里、客程序写不出的私有形式。
  fence、cas、fetchAdd 不在这份函数体里：
  一份函数体发不出 `-pie` 的 svc 和裸映像的 `dwell 0` 或停机。
- **内存序三档标注参数**：`obr::atomic::MemoryOrder::Acquire`（丢本核读缓存后读）、`Release`（写后发布到主板）、
  `SeqCst`（两者叠加）；不提供 relaxed（枚举里没有这个值，写出来就是「没有枚举值」）。
  序必须写 MemoryOrder 的常量，是编译期标注，不进运行时、不进入访存指令、不另发栅栏。
  load/store 三种序发出的访存相同。
- `memory::fence()`（声明也在 `lib/obr/sys/atomic.mr`）是内存栅栏：本核已写的交上主板 + 丢本核读缓存，
  release+acquire 全屏障、只有一档。guest（`-pie`）编译为一次轻量 svc 86（ping，回复 0）；裸映像/内核
  走已有逃逸边界 flush（`dwell 0`）。不加 CPU 指令、不改 ZCP1。内核 `syscall.obr` 编的是裸映像，这条是 `dwell 0`，不能改成 svc。
- **运行时状态**：atomic.load/store 是客程序能写的 volatile 访存（`vld.64` / `vst.64`）；`cas`/`fetchAdd` 在 guest（`-pie`）经监督核
  信箱服务 84/85 串行化（旧值在窗口 `+320`，回复 0 成功、13 地址非法），裸映像/动态库没有信箱
  仍编成停机桩；`memory::fence()` 在 guest 发 svc 86，裸映像/内核走已有逃逸边界 flush（`dwell 0`）。
  单条 load/store 的 acquire/release 缓存动作仍是运行时余量，清单见 README。
- **运行时余量**：单条 `atomic.load` / `atomic.store` 的 acquire/release 缓存动作和窥孔重启仍都是运行时余量；`cas`/`fetchAdd` 在裸映像/动态库没有监督核信箱时仍按 imported 约定编译成停机桩（guest 已走信箱服务 84/85，`memory::fence()` 在 guest 已走 svc 86），清单见 README「运行时余量清单」。

### 不可恢复停机 vs 失败值

| 情形 | 结局 |
| --- | --- |
| volatile 与普通指针隐式互转、`volatile` 非指针或非单字点类型 | 编译拒绝，不产生二进制 |
| 原子常量位址非 64 对齐、内存序不是 MemoryOrder 常量、写 relaxed | 编译拒绝 |
| span/容器下标越界、空 pop、映射缺键（`get` 与 `m[k]`） | 失败值（code 1/2/3，`?` / `try` / `throw` 可接） |
| 字符串下标或 `字符串.sub` 越界 | 版本 2：接住时失败值 code 1；没接住停机且 `rax` 为 -1。版本 1 停机 |
| 字符串空引用的下标、for-in、`sub` | 运行时停机（和 null 集合一样，不造失败值） |
| 空函数指针调用 | 失败值（code 4，`?` / `try` / `@Fails` 可接；未接住终止 `rax = -4`） |
| `panic(...)`、`assert` 失败 | 不可恢复停机：guest 写 file:line 与消息到 fd 2 后按服务 28 退出码 255；裸映像 halt 且 `rax = -1` |
| defer 与析构在失败传播路径 | 照跑（与失败值不冲突：先清理，再按归宿链走） |
| atomic.cas/fetchAdd 在裸映像/动态库调用（没有监督核信箱） | 不可恢复停机（halt 桩，同 imported 约定） |
| 除零、地址错误、基址未按 8 位对齐、负长度切片越界 | 不可恢复停机 |
| MMIO/共享字读到什么值 | 普通值返回（值域是硬件的事，不在语言面） |

## 模块解析与只读清单

模块解析和只读清单已经合入。完整编译时，清单还可以有一行本地动态库的相对路径。检查通过后，这条相对路径留在这次编译里，标准输出可以读回。清单不触发编译期动态库装载；本地版本求解已支持（见下），包注册表、网络拉取、热重载仍没有。

查找顺序仍是各输入 `.obr` 的目录、每个 `-I` 目录、编译器旁 `lib/`（以及上一级 `lib/`）。每个目录里先看平铺 `名字.mr`，名字里有点再看点映射，点换成目录分隔符：

- `import lib.a` 找到 `lib/a.mr`（没有平铺 `lib.a.mr` 时）。
- `import obr.fs.file` 找到 `lib/obr/fs/file.mr`，函数体在旁边的 `lib/obr/fs/file.obr`。官方库在 `lib/obr/<组>/<模块>.mr`，`lib/obr/` 根上没有模块文件。`import` 不写 `.mr`。
- `import obr.sys` 找到平铺 `obr.sys.mr`。`ZerOS-PRO/Resource/User/obr.sys.mr` 继续能被 `import obr.sys` 找到。`import obr.sys.math` 找到 `lib/obr/sys/math.mr`。`import obr.draw.font` 找到 `lib/obr/draw/font.mr`。
- `import math` 这种旧的平铺名字仍找到 `math.mr`。
- 同一个目录里平铺文件和点映射文件都在，或两条搜索路径各有一份不同的**未版本化**头，编译失败「模块名对应了两个头文件」。有版本候选时按最高满足约束的版本选一个。
- 模块名含 `/`、`\`、空段、`.` 或 `..` 时编译失败「模块名不合法」。`import` 语法本身写不出 `..`，清单里的 `module` 行同样检查。
- 版本化导入写成 `import 模块 @ "约束";`；约束是 `*`、精确版本（`1.2.3`/`=1.2.3`）、`>=`/`>`/`<=`/`<`、`^`、`~` 或逗号合取（`>=1.0.0,<2.0.0`），版本允许 `1`/`1.2` 缺省补零。约束不合法报「import 版本约束不合法」，星号导入带约束报「星号导入不能带版本约束」。`import 模块;` 保持旧语义（无约束，最高版本候选）。

`import obr.<组>.*;` 只展开 `obr/<组>/` 这一层的直接子模块，子目录不进去。星号写在名字中间报「星号不能出现在模块名中间」，`import *;` 报「不能写成 import *;」。点名和星号带到同一个模块时只留下一次。源码库仍按清单把函数体并进链接；动态库仍要调用方写 `#DYN`。正例是 `examples/lib-form/use-stat.obr`。

头文件可以 `import` 其它头。源文件已经直接 `import` 的头，仍按出现顺序装，旧程序的头文件顺序不变。只有没有任何源文件直接 `import` 的依赖，才插到导入者前面，这样头文件常量能引用它。循环 import 装到已经在装的那一个为止。

只读清单是头文件旁边的同名文件：`lib/a.mr` 对应 `lib/a.manifest`，`leaf.mr` 对应 `leaf.manifest`。官方库的清单跟着头文件，例如 `lib/obr/env/args.mr` 旁边是 `lib/obr/env/args.manifest`。没有这个文件就和以前一样，实现 `.obr` 必须出现在命令行上。编译器只读它，不创建、不改写。完整编译（不带 `-c`）会把 `impl` 列出的 `.obr` 并进同一次链接；`-c` 仍是一个主 `.obr`，不读清单。任何 Obr 程序都能用这份清单，不是内核专用形式。没有 `zdll` 行的旧清单，链接行为和以前一样。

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
version 1.2.0
abi 1
depends lib.b >=1.0.0
requires lib.c ^2.0.0 abi 1
impl a.obr
zdll a.zdll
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

- 有且只有一行 `module`，名字必须等于 `import` 的模块名。再写一行就是「清单里的模块重复」。
- `impl` 是相对清单文件的 `.obr`。可以多行，同一份实现写两次是「清单里的实现重复」。文件必须存在。
- `impl` 和 `zdll` 先走同一套路径检查。某一段是 `..` 时报「清单路径不能包含 ..」。官方库组目录 `lib/obr/<组>/` 里的 `impl` 可以向上一层再进兄弟组，例如 `../text/num.obr`，再向上仍报「清单路径不能包含 ..」。`zdll` 不接受 `..`。以 `/`、`\` 开头，或盘符后紧跟 `/`、`\`，报「清单路径不能是绝对路径」。空路径、空段、只有 `.` 报「清单路径不合法」。
- `zdll` 至多一行。再写一行报「清单里的 zdll 重复」，两个路径不一样也算写两次。
- 完整编译检查通过后留下这条相对路径，就是清单里写的那一串，不拼目录、不改写。标准输出一行 `zdll 模块名 相对路径`。正例 `zdll a.zdll` 读回 `a.zdll`。没有这一行就不写、也不改链接。`-c` 不读清单，所以也不留下路径、不写这一行。
- 留下路径之后仍然不打开这个文件，不要求它已经存在，不检查后缀，不把它链进程序，不下载，不热重载。`impl` 仍按原规则把 `.obr` 并进链接。路径也不写进程序二进制。
- `version`、`abi`、`depends`/`requires` 已支持（方向 B）：`version` 至多一行，缺省 0.0.0；`abi` 至多一行非负整数，缺省 0（旧清单兼容），当前支持 0..1，超范围报「模块 X 的 ABI 版本 N 不受支持」；`depends`/`requires 模块 约束 [abi N]` 可多行，约束语法同版本化 `import`，缺省约束 `*`，可选 `abi N` 表示需要的目标模块 ABI，不匹配报「模块依赖的 ABI 不兼容」。
- 本地解析：收集搜索路径内同一模块的全部版本候选（`-I` 顺序不决定版本优先级，同版本不同文件才报歧义），按最高满足全部约束的版本确定性选择；约束无法满足报「模块 X 的版本冲突」；无版本候选冲突仍报旧「模块名对应了两个头文件」；同版本多个文件报「模块版本歧义」；清单依赖闭环报「模块依赖成环」；缺失依赖报「找不到 X.mr」。完整编译始终读取清单并解开 `depends`/`requires` 的传递依赖；`-c` 只有需要版本选择（带 `@` 约束或多候选）时才读清单。
- 动态库 ABI 边界：`obrc -shared` / `obrld -shared` 在库旁写 `<库>.obrmeta` 侧车（`obr-module-meta 1`、`module`、`version`、`abi`），可用 `-module-name`、`-module-version`、`-module-abi` 指定。清单有 `zdll` 且同名 `zdll` 路径旁存在 `.obrmeta` 时，编译/链接前核对模块名、版本与 ABI 并拒绝不匹配；没有侧车时保持旧行为（不要求文件存在）。运行时 `#DYN` 装载路径仍不读侧车，本边界只做编译/链接期检查。
- `registry`、`url` 仍是「清单里有不认识的字段」。
- `#` 开头的行是注释。
- 运行时 `#DYN` 仍把模块装成 `/lib/模块名.zdll`。清单里的这一行不改那条装载规则。

## 跨模块常量求值

Sema 在折常量前先登记全部常量声明的名称、模块归属、私有性和是否来自头文件，再按声明顺序求值。求值头文件常量时，若初值引用另一个模块尚未求值的头文件常量（包括 `obr::` 限定名和任意层 `import`），会先完成访问检查，再按需递归折目标常量并继续，同时保存/恢复当前模块与头文件上下文；互指循环会报「常量循环引用」，不会无限递归。

边界不变：同一模块内的后向引用、源文件常量之间的后向引用仍按声明顺序拒绝（报「常量只能使用字面量、枚举或已定义常量」）；头文件常量不能反过来引用源文件常量；`private` 常量跨模块访问在按需求值前仍报「访问私有常量」。只有「头文件常量引用另一个模块的头文件常量」会触发按需先折，源文件常量之间不按需。`obr.fs.binary` 的 `const long MaxBytes = obr::stream::MaxBytes;` 已可单独导入编译；回归见 `Toolchain/library-const-eval.test.mjs`（覆盖嵌套跨模块头、公开库头、同模块前向、头引用源、私有常量和循环引用；默认 ZBIN 与 `--legacy` 共用同一 Sema 逻辑）。

## 还没有

`system.mr`、`std::rout`、宏。没有多重继承。集合没有垃圾回收。`set` 没有下标（数组、列表和 `map` 有下标；`map` 下标支持读取与 `=` 赋值，不支持 `++`/`--` 或复合赋值，见「现在接受」）。语言没有 JSON 类型，也没有硬件随机数。泛型类型别名 `using A[T] = ...;` 还没有（解析期明确拒绝，后续）。`--legacy` 对 `ulong`/`usize` 的 `/`、`%`、`/=`、`%=`、`>>`、`>>>` 明确拒绝（旧 ZAP 能力限制，待后续补齐），不静默按有符号计算。
编译期包注册表、网络拉取、热重载还没有。本地版本求解和版本化导入已支持；`#DYN` 运行时动态库由装载路径从 `/lib/<模块>.zdll` attach，清单里的 `zdll` 在完整编译后留下相对路径，编译期仍不打开、不链进、不下载；`.obrmeta` 侧车只用于编译/链接期 ABI/版本检查，运行时装载器尚未校验。
闭包/lambda/绑定方法已支持 `closure(...)` 两字值（ZCP3/ZBIN 后端）；旧 `fn(...)` 仍是裸代码地址。符号命名规则是稳定承诺。`.mr` 不能声明 `class` / `interface`。
atomic.load/store 是客程序能写的 volatile 解引用（`vld.64` / `vst.64`）；cas/fetchAdd 与 memory::fence 按有没有 `-pie` 在编译期选择（服务 84/85/86，裸映像分别是停机和 `dwell 0`）；单条 load/store 的缓存动作、窥孔重启与 atomic 真并发/fence 顺序的 guest 行为例仍是余量（见 README 余量清单）。
