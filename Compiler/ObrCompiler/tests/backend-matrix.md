# Obr 语言功能回归矩阵（ZCP3 / ZBIN）

从仓库根目录执行 `node Toolchain/obr-backend-matrix.test.mjs`。编译和归档使用默认命令，执行走 `ZbinRuntime` / `Zcp3Core`。`OBRC` 和 `OBRAR` 可指定待测制品；临时目录可由 `OBR_TEST_TMPDIR` 指定，套件结束后清理。无需完整客根、网络或浏览器。

| 用例 | 探针 / 语言特性 | 预期 |
|---|---|---|
| `scalar_arithmetic` | 函数调用、加减乘除模、整数运算 | 编译并执行 ZBIN，`r0=0` |
| `control_flow_switch_goto` | `for`/`continue`、`switch`/`case`/`break`/`default`、`goto`/标号 | 编译并执行 ZBIN，`r0=0` |
| `recursion` | 递归阶乘 | 编译并执行 ZBIN，`r0=0` |
| `enum_and_const` | 枚举、`::` 常量、标量 `const`、枚举 `switch` | 编译并执行 ZBIN，`r0=0` |
| `const_string_and_struct` | `const string`、结构体聚合字面量常量 | 编译并执行 ZBIN，`r0=0` |
| `struct_value_and_pointer` | 结构体值传参/返回/字段、`&` 变量与结构体指针、`*p` | 编译并执行 ZBIN，`r0=0` |
| `packed_and_union` | `@Packed struct` 字节密度字段、`union` 重叠成员读写 | 编译并执行 ZBIN，`r0=0` |
| `string_and_char` | 字符串拼接、下标、`sub`、内容相等、`char` 装箱 | 编译并执行 ZBIN，`r0=0` |
| `array_and_list` | `new array`、`new list`、下标、`length`、`push`/`pop` | 编译并执行 ZBIN，`r0=0` |
| `set_and_map` | `set` 增删查、`map` `put`/`get`/下标/删除、`length` | 编译并执行 ZBIN，`r0=0` |
| `class_interface_virtual` | 类构造、`implements` 接口派发、继承、`@Overwrite` 虚派发 | 编译并执行 ZBIN，`r0=0` |
| `fails_try_throw` | `@Fails`、`throw fail.of`、`try`/`catch (fail e)` | 编译并执行 ZBIN，`r0=0` |
| `defer_lifo` | 块作用域 `defer` 后注册先执行 | 编译并执行 ZBIN，`r0=0` |
| `span_slice` | `span[byte]` 构造、`.count`、下标读写、`sub` | 编译并执行 ZBIN，`r0=0` |
| `function_pointer_scalar` | `&函数`、单字签名的 `fn(long,long):long` 间接调用 | 编译并执行 ZBIN，`r0=0` |
| `out_ref_parameters` | `out`/`ref` 形参及写回 | 编译并执行 ZBIN，`r0=0` |
| `static_local` | 局部 `static` 只初始化一次、跨调用保持 | 编译并执行 ZBIN，`r0=0` |
| `for_in_string_array` | `for (char in string)` 与 `for (long in array)` | 编译并执行 ZBIN，`r0=0` |
| `volatile_and_atomic_load_store` | `volatile long*` 读写、`obr::atomic::load/store` | 编译并执行 ZBIN，`r0=0` |
| `memory_builtins` | `memory::repeat`/`loadOctet`/`compare`/`span`（以 `&局部` 取址） | 编译并执行 ZBIN，`r0=0` |
| `namespace_using_lookup` | `.obr` 嵌套/重开 `namespace`，`using 单名`/`using namespace` 解析类型/常量/函数/`new`/类字段 | 编译并执行 ZBIN，`r0=0` |
| `bad_type` | 类型检查：`int x; x = "bad";` | 退出 1，诊断 `赋值类型不一致` 定位至文件、行和 `main`，无输出 |
| `float_relational` | 浮点 `<`/`<=`/`>`/`>=` | 编译并执行 ZBIN，`r0=0` |
| `fn_aggregate_signature` | `fn(Pair):long` 按值结构体函数指针 | 编译并执行 ZBIN，`r0=0` |
| `interface_aggregate_return` | 接口方法 `Maker::get(): Pair` 按值返回结构体 | 编译并执行 ZBIN，`r0=0` |
| `union_array_list_elements` | `array[U]` 与 `list[U]` 元素 | 编译并执行 ZBIN，`r0=0` |
| `zcp3_low_level_intrinsics` | `import obr.zcp3`、`obr::zcp3::nop()`、`obr::zcp3::locate(...)` | 编译并执行 ZBIN，`r0=0` |
| `canonical_zcp3_zap_line` | `__zap__ { const r1,0,0,0,0,42 }` 六字段规范 ZCP3 行 | 编译并执行 ZBIN，`r0=0` |
| `byte_address_units` | 字节地址：`memory::loadOctet((long)&p + 1L)` 与 `+8L` | 均停止，分别得到 `r0=0` 与 `r0=1` |
| `heap` | 默认可执行文件使用 `--heap-bytes 2097152` | 编译并执行 ZBIN，`r0=0` |
| `pointer_arithmetic_subscript` | 一层 `T*` 的 `p + n`/`n + p`/`p - n`/`p - q`、`p[i]` 读写、`+=`/`-=`、`++`/`--`；long/byte/packed struct/union 步长 | 编译并执行 ZBIN，`r0=0` |
| `memory_alloc_free` | `memory::alloc` 16 字节对齐清零、`p[i]`/`span[byte]` 读写、`free` 复用、`free(null)`/重复释放/零长度失败 | 编译并执行 ZBIN，`r0=0` |
| `unsigned_integers` | `ushort`/`uint`/`ulong`、`usize`/`isize` 别名、`U`/`UL` 后缀、无符号回绕/比较/除法/取余/左移、`enum : ushort`、`@Packed` 位宽/偏移、显式截断与零扩展 | 编译并执行 ZBIN，`r0=0` |
| `type_aliases` | `using Alias = Type;` 链、namespace/using、别名用于字段/变量/集合/`new`/cast/`sizeof`/`alignof`/`offsetof`、泛型实参、const 聚合 | 编译并执行 ZBIN，`r0=0` |
| `const_pointer_readonly` | `const T*` 只读解引用、`T*`→`const T*`、重载区分、字段、`null`、`const volatile` 两序、显式强转写回 | 编译并执行 ZBIN，`r0=0` |
| `ulong_high_division_shift` | `ulong` 高位无符号除/余/右移/比较与 `switch` 边界 | 编译并执行 ZBIN，`r0=0` |
| `const_pointer_arithmetic` | `const T*` 指针算术/下标/`++`/`--` 保留只读属性 | 编译并执行 ZBIN，`r0=0` |
| `float32_long_double` | `float32`/`long double` 真 IEEE 精度、字面量后缀/转换/常量折叠、布局 `sizeof/alignof/offsetof`、结构体/`@Packed`/union/array/list/span/指针、接口/fn/closure/set/map | 编译并执行 ZBIN，`r0=0` |
| `inline_fixed_array` | 内联定长数组 `array[T, N]`：布局 `sizeof`、`length`、下标读写、按值复制、`for-in`、结构体字段与 `span[Struct]` 视图互操作 | 编译并执行 ZBIN，`r0=0` |
| `span_value_elements` | 值元素切片 `span[Struct]`/`span[@Packed]`/`span[union]`/`span[long double]`/`span[float32]` 字段修改回写、整值赋值与越界/长度布局 | 编译并执行 ZBIN，`r0=0` |
| `multilevel_pointer` | 多级指针 `int**`/`long***` 声明、多层解引用读写/复合赋值/`++`/`--`、`&p`、`out`/`ref`、`const T**`/`volatile T**` 分层与中间槽写、重载区分、字段与结构体指针 | 编译并执行 ZBIN，`r0=0` |
| `multilevel_pointer_arithmetic` | `T**` 外层指针算术/下标：`pp[0][0]`、`pp + 1`（步长 8）、`pp + 1 - pp`、`++`/`--` | 编译并执行 ZBIN，`r0=0` |
| `tuple_values` | 元组 `tuple[T1,T2]`：布局 `sizeof/alignof`、字面量、下标读写、值拷贝、`ref` 元素、`length`、结构体字段与堆数组元素 | 编译并执行 ZBIN，`r0=0` |
| `option_result_values` | `Option[T]`/`Result[T,E]`：`Type::Variant` 构造、`isSome/isNone/isOk/isErr`、`unwrapOr`、`unwrap/unwrapErr` 失败值 code 5/6/7、结构体/元组 payload、数组值 | 编译并执行 ZBIN，`r0=0` |
| `tuple_float_long_double` | 元组内 `long double`/`float32` payload 布局与值 | 编译并执行 ZBIN，`r0=0` |
| `complex_values` | 复数值类型 `complex[T]`：别名/构造/分量字段/加减乘除与积、共轭/比较（float32/float/double/long double 真精度） | 编译并执行 ZBIN，`r0=0` |
| `fixed_values` | 定点值类型 `fixed[F]`：别名/构造/四则与缩放舍入、raw 访问、比较与布局 | 编译并执行 ZBIN，`r0=0` |
| `vector_values` | 向量值类型 `vector[T, N]`：别名/构造/下标/元素级算术与位运算、相等、length | 编译并执行 ZBIN，`r0=0` |
| `object` / `archive` | 默认 `obrc -c` / `obrar r` | 产物均为 ZBIN，分别为 object / archive |
| `debug` | 默认 `obrc -debug` | 侧车为 `obr-zbin-debug 1`，按实际 ZBIN 代码验证 |

## 补充覆盖

- `obr-namespace-using.test.mjs`：版本化 `.mr`、私有成员、歧义、命名空间绑定与链接。
- `obr-type-integers.test.mjs`、`obr-type-alias-constptr.test.mjs`、`obr-pointer-memory.test.mjs`、`obr-multilevel-pointer.test.mjs`：内存布局、无符号算术、指针限定符与非法写入/转换。
- `obr-float-types.test.mjs`、`obr-inline-array.test.mjs`、`obr-span-value-elements.test.mjs`、`obr-tuples.test.mjs`、`obr-option-result.test.mjs`、`obr-complex.test.mjs`、`obr-fixed.test.mjs`、`obr-vector.test.mjs`：各类值的布局、复制、调用约定、边界与定位诊断。
- `obr-large-string.test.mjs`、`library-const-eval.test.mjs`、`update-lvalue.test.mjs`：大字面量与字符串辅助函数、跨模块常量与可见性、一般左值和 volatile 更新。
- `zcp3-obr.test.mjs`、`zbin-debug-map.test.mjs`：对象、归档、链接、侧车与语言工具互操作；用原始旧格式标记和旧侧车验证拒绝。`w44-c1raw.test.mjs` 检查旧内联汇编的定位拒绝，同时执行规范 ZCP3 内联汇编。
- `zcp3-obr2.test.mjs`、`w43-c1default.test.mjs`：编译后以五字进程入口、r61 线程头和 Wire 同步服务验证 argv、UTF-8、panic 与退出。
- `zcp3-tool.test.mjs` 和 `zcp3-exec.test.mjs`：当前 57 条指令的汇编、反汇编、诊断和执行回归。
