# Obr 编译器 Lint 规范

`obrc --lint`（别名 `--check`、`--mode=lint`）是只检查、不产出映像/对象的保守 lint 模式。它复用编译器的完整前端（parse/resolve/sema），并支持全部当前 ZCP3 语言特性；默认后端为 ZCP3/ZBIN，使用 `--legacy` 时按旧后端的语言子集做兼容性检查。

## 1. 行为与流水线

`--lint` 模式：

1. 读取并解析输入 `.obr`（`parse` 阶段）；
2. 解析 import/模块清单/头文件并组合编译单元（`resolve` 阶段）；
3. 在 Sema 折叠常量、展开元组/插入辅助节点之前，对已解析的 AST 运行保守 lint（`lint` 阶段）；
4. 运行完整 `obr::check` 语义与类型验证（`sema` 阶段）；
5. 不调用代码生成/写入，不产出任何映像、对象或 `.debug` 文件。

阶段顺序选择 `parse → resolve → lint → sema` 的原因：Sema 会把局部 `const` 引用折叠成字面量（`checkExprName` 用常量值替换 Name 节点），也会把元组解构、基类析构等展开成合成语句；在 Sema 之前分析能保留真实声明与引用，避免未使用变量/常量的误报。Sema 仍然执行，因此所有类型/语义错误都会像普通编译一样被报告，不会因为 lint 丢失检查。

支持与编译相同的输入解析、`-I/--include`、`-version/--language-version`、`--legacy/--backend` 和导出模块清单；但 lint 不接受输出/代码生成选项：

- 冲突选项（报 `CLI004`，退出码 2）：`-o/--output`、`-c/--compile-only`、`-shared/--shared`、`-driver/--driver`、`-S/--source-object`、`-zap/--zap`、`-pie/--pie`、`-flat/--flat`、`--guest-panic`、`--bit-address-memory`、`--heap-bytes`、`-const-base`、`-static-base`、非零 `-slot`。
- 允许的选项：输入文件、`-I/--include`、`-version/--language-version`、`--legacy`/`--zbin`/`--backend`、`-public-header`、所有诊断/进度/日志/颜色选项、`--deny-warnings`、查询动作。

## 2. 退出码

| 退出码 | lint 模式含义 |
|---|---|
| `0` | 解析/解析模块/语义均通过，且没有 `error`；可以有 warning（除非给了 `--deny-warnings`）。 |
| `1` | 存在 `error`（parse/模块/sema/IO/后端前端门禁等），或给了 `--deny-warnings` 且存在至少一个 warning。 |
| `2` | CLI 参数用法错误：缺输入、未知选项、缺值、非法取值、模式/输出冲突（与 `obrc` 现有用法约定一致）。 |

> IO 错误（例如输入文件不存在）沿用 `obrc` 现有约定：作为运行诊断 `IO001` 返回退出码 1，人类模式输出原始错误文本，JSON 模式输出 `obr-diagnostics` 文档。用法/新 CLI 选项错误为退出码 2。

## 3. 诊断输出

- 默认人类格式：`<file>:<line>: warning[LINT00x]: <消息>`，后附 `help:` 与 `doc:` 行（见 [Diagnostics.md](Diagnostics.md)）。
- `--diagnostic-format=json`：stderr 输出单行 `obr-diagnostics` 文档（`mode="lint"`），每条 lint 记录 `stage="lint"`、`severity="warning"`、`code` 为下述稳定码，`file`/`line` 尽量定位到声明/语句行，`notes` 为 `[]`，`help` 为修复建议，`doc` 指向本文对应锚点。
- lint 诊断在 `sema` 错误之前收集并按 `file`、`line`、`code` 稳定排序；即使后续 Sema 失败，已收集的 warning 与 error 会同时出现在诊断列表中，退出码为 1。
- `--deny-warnings`（别名 `-Werror`）把任意 warning 升级为退出码 1，但不改变 severity（仍为 `warning`），便于 CI 阻断。

## 4. 规则列表

所有规则默认启用、严重级别均为 `warning`、规则码稳定。`obrc --list-rules` 人类输出为每行 `CODE\tname\tseverity\tsummary`；`obrc --list-rules --diagnostic-format=json` 输出：

```json
{"schema":"obr-lint-rules","version":1,"rules":[
  {"schema":"obr-lint-rule","version":1,"code":"LINT001","name":"unused-local-variable","severity":"warning","defaultEnabled":true,"summary":"...","description":"...","example":"...","fix":"...","doc":"Compiler/ObrCompiler/docs/Lint.md#LINT001"}
]}
```

### <a id="LINT001"></a>LINT001 — unused-local-variable（未使用局部变量）

- **严重级别**：warning。
- **检测**：函数/方法/lambda 内声明的局部变量（`var[T]`/`T x;`、`var (a, b) = ...` 元组解构、`for (var[T] x in ...)` 循环变量）在整个函数（含嵌套块与 lambda 体）中没有任何 `Name` 引用。
- **保守性与低误报**：按名字计数：同名变量的任何引用都视为使用（只会有漏报，不会因作用域遮蔽误报）；跳过 `__obr_`/`_` 前缀名与 `__` 前缀函数；初始化表达式含调用/转换/`new`/`await`/`++` 等可能副作用或运行期检查的变量不报（例如 RAII 生命周期绑定、`long ignored = close(fd)`、可能触发失败检查的指针转换）；调用点 `f(...)` 的函数指针名也按引用计（`Call::text` 不是 `Name` 子节点）；`try/catch` 的 catch 变量不报（常见语法占位）；包含 `__zap__` 内联汇编的函数跳过未使用变量/常量规则（汇编可能直接使用帧槽）；参数不纳入未使用规则（接口/override/回调签名常需要占位参数）。
- **示例（触发）**：

```obr
#VERSION 2
deRfun main(): int {
  long unused = 1L;
  return 0;
}
```

- **修复**：删除变量，或在后续计算中使用它。

### <a id="LINT002"></a>LINT002 — unreachable-code（不可达代码）

- **严重级别**：warning。
- **检测**：同一语句列表中，在确定不会顺序落入下一条的语句（`return`、`break`、`continue`、`goto`、`throw`、`panic`）之后，直到下一个 `Label`/`case`/`default` 之前出现的可执行语句（忽略空语句 `Nop`）。每个终止区间只报第一条。
- **保守性与低误报**：遇到 `Label`、`case`、`default` 即恢复可达；不推断 `if/else` 双分支终止（只按直接终止语句触发），因此不会把能被 `goto` 或 `switch` 分支到达的代码误报；不跨越 `switch` 分支体推断。
- **示例（触发）**：

```obr
#VERSION 2
deRfun main(): int {
  return 0;
  long dead = 1L;
}
```

- **修复**：删除不可达语句，或调整控制流/补上可达标号。

### <a id="LINT003"></a>LINT003 — unused-local-constant（未使用局部常量）

- **严重级别**：warning。
- **检测**：函数内局部 `const` 常量声明后，在函数体中没有被任何表达式引用。由于 lint 在 Sema 常量折叠前运行，引用仍以 `Name` 节点存在，因此不会因折叠内联而误报。
- **示例（触发）**：

```obr
#VERSION 2
deRfun main(): int {
  const long Limit = 4L;
  return 0;
}
```

- **修复**：删除未使用的局部常量，或在表达式中使用它。

### <a id="LINT004"></a>LINT004 — self-assignment（变量自赋值）

- **严重级别**：warning。
- **检测**：普通赋值表达式 `=` 的左右两侧是同一个简单变量名（`x = x;`）。复合赋值（`+=` 等）、成员链/下标等可能带副作用的左值不在本规则内，避免复杂表达式的误报。
- **示例（触发）**：

```obr
#VERSION 2
deRfun main(): int {
  long value = 1L;
  value = value;
  return 0;
}
```

- **修复**：修正右值为真正要赋的值，或删除无操作赋值。

## 5. 查询与文档

- `obrc --list-rules`：列出全部规则（人类表格或 JSON）。
- `obrc --explain LINT001`：显示规则标题、说明、常见原因、修复建议、示例与文档路径；`--diagnostic-format=json` 输出 `obr-explain` JSON。
- 规则码对应文档锚点：本文 `#LINT001`、`#LINT002`、`#LINT003`、`#LINT004`。

## 6. ZCP3 新语言特性兼容

lint 模式使用与普通编译相同的前端与 Sema（默认 `unit.zcp3 = true`），因此原生支持并检查：

- closure / lambda / 绑定方法（含捕获与 fn/closure 类型）
- `float32` / `long double`
- 元组与元组解构、`Option` / `Result`
- `complex[T]` / `fixed[F]` / `vector[T, N]`
- inline array `array[T, N]`
- span values / 值元素切片
- 多级指针 `T**` / `T***`、`const T*`、volatile
- namespace / using / 类型别名
- 新语言特性的函数体同样会应用 lint 规则（例如未使用局部变量、不可达语句），并通过完整 Sema 校验；`--legacy` 下仍按旧后端的语言子集规则报告不支持（`SEMA017`）。

## 7. 限制

- 不提供自动修复（`--fix` 未实现）；`help`/`explain` 给出修复建议。
- 未使用分析按名字进行，属于保守近似（同名遮蔽可能漏报，不会误报）；不检查未使用参数、未使用 import 或跨过程分析，以避免现有仓库/库代码中的高误报。
- 规则不改变普通编译输出或旧后端行为；lint 仅新增只读检查通道。
