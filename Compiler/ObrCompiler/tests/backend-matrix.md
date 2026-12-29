# Obr 语言特性 × 后端差分矩阵

差分回归脚本：`Toolchain/obr-backend-matrix.test.mjs`（从仓库根执行 `node Toolchain/obr-backend-matrix.test.mjs`）。

- ZCP3 列使用默认 ZCP3/ZBIN 后端的 `-zbin` 编译，产物为 `ZBIN`；执行走 `ZbinRuntime`/`Zcp3Core`。
- legacy 列使用 `--legacy` 编译；本矩阵的 `both` 正例产物都是原生 `ZNB1`，执行走 `NativeRun`。失败/差异负例检查退出码、stderr 明确定位诊断和“无输出文件”。
- 工作目录是仓库内 `dev/tmp/obr-backend-matrix-*` 唯一临时目录，测试 `finally` 清理；不依赖网络、浏览器或全量 build-guest。
- 三类分布：**both 28 + zcp3-only 20 + legacy-intentional 7 = 55 条**。实际运行结果：55/55 通过。

## 矩阵

| # | 类别 | 条目（测试行名） | 探针/语言特性 | ZCP3（默认 `-zbin`） | legacy（`--legacy`） |
|---:|---|---|---|---|---|
| 1 | both | `scalar_arithmetic` | 函数调用、加减乘除模、整数运算 | 编译 `ZBIN`，执行 `r0=0` | 编译 `ZNB1`，执行 `r0=0` |
| 2 | both | `control_flow_switch_goto` | `for`/`continue`、`switch`/`case`/`break`/`default`、`goto`/标号 | 编译运行 `r0=0` | 编译运行 `r0=0` |
| 3 | both | `recursion` | 递归阶乘 | 编译运行 `r0=0` | 编译运行 `r0=0` |
| 4 | both | `enum_and_const` | 枚举、`::` 常量、标量 `const`、枚举 `switch` | 编译运行 `r0=0` | 编译运行 `r0=0` |
| 5 | both | `const_string_and_struct` | `const string`、结构体聚合字面量常量 | 编译运行 `r0=0` | 编译运行 `r0=0` |
| 6 | both | `struct_value_and_pointer` | 结构体值传参/返回/字段、`&` 变量与结构体指针、`*p` | 编译运行 `r0=0` | 编译运行 `r0=0` |
| 7 | both | `packed_and_union` | `@Packed struct` 字节密度字段、`union` 重叠成员读写 | 编译运行 `r0=0` | 编译运行 `r0=0` |
| 8 | both | `string_and_char` | 字符串拼接、下标、`sub`、内容相等、`char` 装箱 | 编译运行 `r0=0` | 编译运行 `r0=0` |
| 9 | both | `array_and_list` | `new array`、`new list`、下标、`length`、`push`/`pop` | 编译运行 `r0=0` | 编译运行 `r0=0` |
| 10 | both | `set_and_map` | `set` 增删查、`map` `put`/`get`/下标/删除、`length` | 编译运行 `r0=0` | 编译运行 `r0=0` |
| 11 | both | `class_interface_virtual` | 类构造、`implements` 接口派发、继承、`@Overwrite` 虚派发 | 编译运行 `r0=0` | 编译运行 `r0=0` |
| 12 | both | `fails_try_throw` | `@Fails`、`throw fail.of`、`try`/`catch (fail e)` | 编译运行 `r0=0` | 编译运行 `r0=0` |
| 13 | both | `defer_lifo` | 块作用域 `defer` 后注册先执行 | 编译运行 `r0=0` | 编译运行 `r0=0` |
| 14 | both | `span_slice` | `span[byte]` 构造、`.count`、下标读写、`sub` | 编译运行 `r0=0` | 编译运行 `r0=0` |
| 15 | both | `function_pointer_scalar` | `&函数`、单字签名的 `fn(long,long):long` 间接调用 | 编译运行 `r0=0` | 编译运行 `r0=0` |
| 16 | both | `out_ref_parameters` | `out`/`ref` 形参及写回 | 编译运行 `r0=0` | 编译运行 `r0=0` |
| 17 | both | `static_local` | 局部 `static` 只初始化一次、跨调用保持 | 编译运行 `r0=0` | 编译运行 `r0=0` |
| 18 | both | `for_in_string_array` | `for (char in string)` 与 `for (long in array)` | 编译运行 `r0=0` | 编译运行 `r0=0` |
| 19 | both | `volatile_and_atomic_load_store` | `volatile long*` 读写、`obr::atomic::load/store` | 编译运行 `r0=0` | 编译运行 `r0=0` |
| 20 | both | `memory_builtins` | `memory::repeat`/`loadOctet`/`compare`/`span`（以 `&局部` 取址） | 编译运行 `r0=0` | 编译运行 `r0=0` |
| 21 | both | `namespace_using_lookup` | `.obr` 嵌套/重开 `namespace`，`using 单名`/`using namespace` 解析类型/常量/函数/`new`/类字段 | 编译运行 `r0=0` | 编译运行 `r0=0` |
| 22 | both | `shared_negative_type_error` | 共同负例：`int x; x = "bad";` | 编译退出 1，stderr 含 `文件:行: main: 赋值类型不一致`，无输出 | 同 ZCP3，无输出 |
| 23 | zcp3-only | `float_relational` | 浮点 `<`/`<=`/`>`/`>=` | 编译运行 `r0=0` | 退出 1，明确拒绝 `关系运算只能比较相同的整数类型`，无输出 |
| 24 | zcp3-only | `fn_aggregate_signature` | `fn(Pair):long` 按值结构体函数指针 | 编译运行 `r0=0` | 退出 1，`fn 的签名只接受单字类型`，无输出 |
| 25 | zcp3-only | `interface_aggregate_return` | 接口方法 `Maker::get(): Pair` 按值返回结构体 | 编译运行 `r0=0` | 退出 1，`接口方法不能返回结构体 Maker::get`，无输出 |
| 26 | zcp3-only | `union_array_list_elements` | `array[U]` 与 `list[U]` 元素 | 编译运行 `r0=0` | 退出 1，`集合元素不能是 union`，无输出 |
| 27 | zcp3-only | `zcp3_low_level_intrinsics` | `import obr.zcp3`、`obr::zcp3::nop()`、`obr::zcp3::locate(...)` | 编译运行 `r0=0` | 退出 1，`没有这种库函数 obr::zcp3::nop`，无输出 |
| 28 | zcp3-only | `canonical_zcp3_zap_line` | `__zap__ { const r1,0,0,0,0,42 }` 六字段规范 ZCP3 行 | 编译运行 `r0=0` | 退出 1，`无法编码 const r1,0,0,0,0,42`，无输出 |
| 29 | zcp3-only | `byte_address_units` | 字节地址探针 `memory::loadOctet((long)&p + 1L)` 与位地址对照 `+ 8L` | `+1L` 编译运行 `r0=0`；`+8L` 运行 `r0=1`（字节地址） | 两者均编译为 `ZNB1`；`+1L` 不能得到成功 `r0=0`（位地址语义下越界/失配），`+8L` 运行 `r0=0`（保留位地址单位） |
| 30 | zcp3-only | `zcp3_only_flags` | ZCP3 专用选项 `--guest-panic`、`--heap-bytes 2097152 --bit-address-memory` | 均编译成功产出 `ZBIN`（`--guest-panic` 简单程序可执行返回 0） | 均退出 1，分别明确报 `--guest-panic 只配 ZBIN/ZCP3`、`--heap-bytes/--bit-address-memory 只用于 ZBIN/ZCP3`，无输出 |
| 31 | zcp3-only | `pointer_arithmetic_subscript` | 一层 `T*` 的 `p + n`/`n + p`/`p - n`/`p - q`、`p[i]` 读写、`+=`/`-=`、`++`/`--`；long/byte/packed struct/union 步长 | 编译运行 `r0=0`（步长按真实布局：long 8、byte 1、@Packed `Two` 17、union 8） | 退出 1，带 `文件:行: main:` 明确拒绝 `指针算术/下标只在 ZCP3/ZBIN 后端支持`，无输出 |
| 32 | zcp3-only | `memory_alloc_free` | `memory::alloc` 16 字节对齐清零、`p[i]`/`span[byte]` 读写、`free` 复用、`free(null)`/重复释放/零长度失败 | 编译运行 `r0=0`（失败返回 null/-22，不 halt） | 退出 1，带 `文件:行: main:` 明确拒绝 `memory::alloc/free 只在 ZCP3/ZBIN 后端支持`，无输出 |
| 33 | legacy-intentional | `legacy_zap_statement` | 旧 ZAP 行 `__zap__ { place r1, 20 }` | 退出 1，定位错误 `文件:4: main: ZCP3 backend: __zap__: ZCP3 UnknownOpcode`，无输出 | 编译 `ZNB1`，执行 `r0=0` |
| 34 | legacy-intentional | `legacy_zap_text_flag` | `-zap` 旧文本侧车 | `-zap` 退出 1，`-zap 是旧 ZAP 文本…（用 --legacy）`，无输出/`.zap` | `-zap` 编译成功，写 `<输出>.zap`，文本保留 `place r1, 20` |
| 35 | legacy-intentional | `legacy_only_source_object_and_const_base` | 旧专用选项 `-c -S`、`-const-base 4096`；混用 `--legacy -zbin` | 前两者均退出 1 明确报旧选项；混用 `-zbin` 也退出 1，无输出 | `-c -S` 写 `ZLO1`；`-const-base 4096` 写 `ZNB1` |
| 36 | legacy-intentional | `legacy_object_and_archive_formats` | `-c` 对象与 `obrar` 归档 | `-c` 写 `ZBIN` kind=4 对象；`obrar --zbin` 写 `ZBIN` kind=5 归档；默认归档明确拒绝 `ZLO1` 成员且无输出 | `--legacy -c` 写 `ZLO1`；`obrar --legacy` 写 `ZLA1` |
| 37 | legacy-intentional | `legacy_slot_layout` | 旧槽布局 `-slot 1` 与越界 `-slot 16` | `-slot 1` 与基础镜像逐字节相同（兼容 no-op）；`-slot 16` 拒绝 | `-slot 1` 相对基础镜像改变地址布局字节；`-slot 16` 拒绝 |
| 38 | legacy-intentional | `legacy_pie_flat_modes` | `-pie`/`-flat` 旧模式 | `-pie`/`-flat` 均产出 `ZBIN` 且与基础镜像逐字节相同 | `--legacy -pie -slot 0` 与 `-flat` 产出 `ZPB1` v3（旧重定位/布局模式） |
| 39 | legacy-intentional | `legacy_debug_sidecar_format` | `-debug` 侧车格式 | `<输出>.debug` 以 `obr-zbin-debug 1` 开头 | `<输出>.debug` 以 `obr-debug 2` 开头（原生 ZNB1 对照表） |
| 40 | both | `unsigned_integers` | `ushort`/`uint`/`ulong`、`usize`/`isize` 别名、`U`/`UL` 后缀、无符号回绕/比较/除法/取余/左移、`enum : ushort`、`@Packed` 位宽/偏移、显式截断与零扩展 | 编译 `ZBIN`，执行 `r0=0` | 编译 `ZNB1`，执行 `r0=0`（64 位 `/`、`%`、右移除外，见第 43 行） |
| 41 | both | `type_aliases` | `using Alias = Type;` 链、namespace/using、别名用于字段/变量/集合/`new`/cast/`sizeof`/`alignof`/`offsetof`、泛型实参、const 聚合 | 编译运行 `r0=0` | 编译运行 `r0=0` |
| 42 | both | `const_pointer_readonly` | `const T*` 只读解引用、`T*`→`const T*`、重载区分、字段、`null`、`const volatile` 两序、显式强转写回 | 编译运行 `r0=0` | 编译运行 `r0=0` |
| 43 | zcp3-only | `ulong_high_division_shift` | `ulong` 高位无符号除/余/右移/比较与 `switch` 边界 | 编译运行 `r0=0` | 退出 1，带 `文件:行: main:` 明确拒绝 `无符号 64 位除法/取余只在 ZCP3/ZBIN 后端支持`，无输出 |
| 44 | zcp3-only | `const_pointer_arithmetic` | `const T*` 指针算术/下标/`++`/`--` 保留只读属性 | 编译运行 `r0=0` | 退出 1，带 `文件:行: main:` 明确拒绝 `指针算术/下标只在 ZCP3/ZBIN 后端支持`，无输出 |
| 45 | zcp3-only | `float32_long_double` | `float32`/`long double` 真 IEEE 精度、字面量后缀/转换/常量折叠、布局 `sizeof/alignof/offsetof`、结构体/`@Packed`/union/array/list/span/指针、接口/fn/closure/set/map | 编译 `ZBIN`，执行 `r0=0` | 退出 1，明确拒绝 `float32 只在 ZCP3/ZBIN 后端支持（-legacy 不支持）`，无输出 |
| 46 | zcp3-only | `inline_fixed_array` | 内联定长数组 `array[T, N]`：布局 `sizeof`、`length`、下标读写、按值复制、`for-in`、结构体字段与 `span[Struct]` 视图互操作 | 编译 `ZBIN`，执行 `r0=0` | 退出 1，带 `文件:行: main:` 明确拒绝 `定长数组 array[T, N] 只在 ZCP3/ZBIN 后端支持（--legacy 不支持）`，无输出 |
| 47 | zcp3-only | `span_value_elements` | 值元素切片 `span[Struct]`/`span[@Packed]`/`span[union]`/`span[long double]`/`span[float32]` 字段修改回写、整值赋值与越界/长度布局 | 编译 `ZBIN`，执行 `r0=0` | 退出 1，带 `文件:行: main:` 明确拒绝 `span 的 struct/union 元素只在 ZCP3/ZBIN 后端支持（--legacy 不支持）`，无输出 |
| 48 | both | `multilevel_pointer` | 多级指针 `int**`/`long***` 声明、多层解引用读写/复合赋值/`++`/`--`、`&p`、`out`/`ref`、`const T**`/`volatile T**` 分层与中间槽写、重载区分、字段与结构体指针 | 编译 `ZBIN`，执行 `r0=0` | 编译 `ZNB1`，执行 `r0=0` |
| 49 | zcp3-only | `multilevel_pointer_arithmetic` | `T**` 外层指针算术/下标：`pp[0][0]`、`pp + 1`（步长 8）、`pp + 1 - pp`、`++`/`--` | 编译运行 `r0=0`（外层元素是 `T*`，步长 8） | 退出 1，带 `文件:行: main:` 明确拒绝 `指针算术/下标只在 ZCP3/ZBIN 后端支持`，无输出 |
| 50 | both | `tuple_values` | 元组 `tuple[T1,T2]`：布局 `sizeof/alignof`、字面量、下标读写、值拷贝、`ref` 元素、`length`、结构体字段与堆数组元素 | 编译 `ZBIN`，执行 `r0=0` | 编译 `ZNB1`，执行 `r0=0` |
| 51 | both | `option_result_values` | `Option[T]`/`Result[T,E]`：`Type::Variant` 构造、`isSome/isNone/isOk/isErr`、`unwrapOr`、`unwrap/unwrapErr` 失败值 code 5/6/7、结构体/元组 payload、数组值 | 编译 `ZBIN`，执行 `r0=0` | 编译 `ZNB1`，执行 `r0=0` |
| 52 | zcp3-only | `tuple_float_long_double` | 元组内 `long double`/`float32` payload 布局与值 | 编译 `ZBIN`，执行 `r0=0` | 退出 1，带定位诊断 `float32 只在 ZCP3/ZBIN 后端支持（-legacy 不支持）`，无输出 |
| 53 | zcp3-only | `complex_values` | 复数值类型 `complex[T]`：别名/构造/分量字段/加减乘除与积、共轭/比较（float32/float/double/long double 真精度） | 编译 `ZBIN`，执行 `r0=0` | 退出 1，带定位诊断 `complex 复数值类型只在 ZCP3/ZBIN 后端支持（--legacy 不支持）`，无输出 |
| 54 | zcp3-only | `fixed_values` | 定点值类型 `fixed[F]`：别名/构造/四则与缩放舍入、raw 访问、比较与布局 | 编译 `ZBIN`，执行 `r0=0` | 退出 1，带定位诊断 `定点 fixed[F] 只在 ZCP3/ZBIN 后端支持（--legacy 不支持）`，无输出 |
| 55 | zcp3-only | `vector_values` | 向量值类型 `vector[T, N]`：别名/构造/下标/元素级算术与位运算、相等、length | 编译 `ZBIN`，执行 `r0=0` | 退出 1，带定位诊断 `向量 vector[T, N] 只在 ZCP3/ZBIN 后端支持（--legacy 不支持）`，无输出 |

补充：第 21 行覆盖 `.obr namespace` / `using`/`using namespace` 在两种后端的正向执行；更细的 `.mr` 匹配、版本化导入、public/private、歧义诊断、闭包/泛型/对象归档路径见 `Toolchain/obr-namespace-using.test.mjs`。第 40/41/42 行另行覆盖无符号整数族、`using Alias = Type;` 与 `const T*` 的两后端正向执行；更细的字面量边界、回绕、`sizeof`/`alignof`/`offsetof`/packed/span/指针步长、泛型/头文件版本化导入/对象归档链接、别名成环/冲突和只读指针负例见 `Toolchain/obr-type-integers.test.mjs` 与 `Toolchain/obr-type-alias-constptr.test.mjs`。旧后端不能正确计算 64 位无符号 `/`、`%`、`>>`、`>>>`（旧 `udiv` 只接受 `< 2^63`，右移为算术右移），Sema 用 `文件:行:` 明确拒绝；旧后端也不支持 `const T*` 的指针算术（沿用现有 legacy 指针算术拒绝），均不静默错算。第 24/25 行用 struct 作代表；`zcp3-obr2.test.mjs` 已覆盖 struct/@Packed/union/span 四类聚合函数指针，以及 legacy 对四类聚合函数指针/接口聚合返回的拒绝。`both` 中简单程序在 legacy 侧都走原生 `ZNB1`，未用 `ZPB1` 解释器。

## 实测口径 / 疑似缺口观察（本轮探测）

1. **`-slot` 实际范围 = `0..15`（口径记录，非失败项）**：当前根 `obrc.exe` 对 `--legacy` 和 `-zbin` 都接受 `0..15`（实测 `-slot 8`、`-slot 15` 成功），`-slot 16` 才报 `-slot 超出编译器核心槽上限 15`。基线 HEAD `0a76f82` 的旧 README 曾写 `0–7`，当前工作区并行文档改动已把说明对齐为 `0–15`；本矩阵只锁定 `-slot 1` 的旧布局差异和 `-slot 16` 拒绝，不把 `8..15` 作为门禁条件。
2. **`-no-block-lower` 被 `--legacy` 静默接受**：README 将它列在 ZCP3/ZBIN 选项下；实测 `--legacy -no-block-lower` 退出 0 并产出 `ZNB1`（legacy 没有块降级路径，等同忽略）。未纳入矩阵门禁，建议明确它是兼容别名还是应在旧链路拒绝，并在文档中写清。
3. **非 ASCII 路径上的 `import` 查找崩溃（环境观察）**：源文件/输出位于含中文用户名等非 ASCII 路径时，编译带 `import memory;` 的源会以 `std::filesystem::filesystem_error: Cannot convert character sequence: Illegal byte sequence` 崩溃（无 `-I` 时在 import 查找阶段）。本测试使用仓库内 ASCII 唯一临时目录规避；未纳入语言特性矩阵，但属于可复现的宿主路径健壮性缺口。

补充（批次 2A）：第 46/47 行覆盖内联定长数组 `array[T, N]` 与值元素切片 `span[Struct]`/`span[@Packed Struct]`/`span[union]`/`span[long double]`/`span[float32]` 的 ZCP3 正向执行与 legacy 定位拒绝；更细的布局步长、嵌套数组、下标边界/失败链、值拷贝、集合元素、泛型/别名/namespace、对象/归档/链接和负例诊断见 `Toolchain/obr-inline-array.test.mjs` 与 `Toolchain/obr-span-value-elements.test.mjs`。legacy 对新增的定长数组与聚合/long double/float32 span 值元素均明确拒绝，不静默错算；旧 `span[byte]`/标量/指针切片与 `array[T]` 堆集合语义保持不变。

补充（批次 2B）：第 48/49 行覆盖多级指针 `T**`/`T***` 的两后端正向执行与 ZCP3 外层指针算术/下标、legacy 定位拒绝；更细的任意层声明、`&` 字段/下标、多层 `const`/`volatile` 正负例、非法目标诊断（void/string/class/interface/collection/span/fixed/fn/closure）、结构体/`@Packed`/union/类字段、集合/`array[T, N]`/`span[T**]` 元素、别名/namespace/泛型/fn/closure/接口、out/ref、对象/归档/链接/共享库/驱动、调试侧车与确定性见 `Toolchain/obr-multilevel-pointer.test.mjs`。多层 `const` 规则：`const T**` 的中间指针槽 `*pp` 可重新赋值但类型为 `const T*`，`**pp` 写入被拒；`T** -> const T**` 隐式拒绝（显式强转才放行）；`volatile T**` 沿解引用链逐层按 volatile 访问，volatile 与普通指针隐式互转仍拒绝。

补充（批次 3A）：第 50/51/52 行覆盖元组值类型 `tuple[T1,T2,...]` 与标准值类型 `Option[T]`/`Result[T,E]` 的两后端正向执行及 ZCP3 `float32`/`long double` 元组 payload、legacy 定位拒绝；更细的异构/嵌套布局、跨参数返回/结构体字段/集合/泛型/别名/namespace/fn/closure/接口、取址与 out/ref、Option/Result 多字 payload/嵌套/`try`/`@Fails`/未接住失败码、对象归档链接与负例诊断见 `Toolchain/obr-tuples.test.mjs` 与 `Toolchain/obr-option-result.test.mjs`。两者均以普通内联 struct 聚合值语义承载（无堆分配/无 GC/无对象头）；legacy 支持普通聚合元组与 Option/Result，但对 float32/long double payload、接口聚合返回、聚合 fn 签名和 closure 按既有规则明确拒绝。

补充（批次 3B）：第 53/54/55 行覆盖复数值类型 `complex[T]`、定点值类型 `fixed[F]` 与向量值类型 `vector[T, N]` 的 ZCP3 正向执行与 legacy 定位拒绝；更细的 `complex[float32]`/`complex[float]`/`complex[double]`/`complex[long double]` 真精度与 NaN/Inf/零除数/溢出安全缩放 Smith 除、分量与 `conj()/real()/imag()` 方法、`abs()` 定位限制、`fixed[F]` 0..31 最近偶数转换/64×64→128 乘法/128÷64 除法/除零失败与回绕规则、`vector[T, N]` 多 T/N 连续布局/越界 code 1/元素级算术位运算与相等、ZCP3 32 位 lane `vector` 块指令 add/sub/mul/xor 路径、聚合/集合/泛型/别名/namespace/fn/closure/接口、对象/归档/链接与负例见 `Toolchain/obr-complex.test.mjs`、`Toolchain/obr-fixed.test.mjs` 与 `Toolchain/obr-vector.test.mjs`。三者均只在 ZCP3/ZBIN 后端实现，legacy 带 `文件:行:` 定位明确拒绝，不静默错算。

本轮矩阵探测的 55 条在根 `obrc.exe` 上全部通过；**未发现本矩阵覆盖的文档已声明特性存在“文档说支持但当前 ZCP3 编译器失败”的疑似缺口**。若后续并行改动重建了 `obrc.exe`，请以新二进制重跑本矩阵。
