# obrc CLI 规范

本文档是 Obr 编译器驱动 `obrc` 的正式命令行规范。旧单横线语法、选项、输出和退出码保持兼容；新增的产品化选项均建立在独立的 support/buffer 层（`src/support/`）上，不改变旧后端的代码生成与语义。

相关文档：

- [Diagnostics.md](Diagnostics.md)：诊断、进度、日志、timings 的 JSON schema 与错误码表。
- [Lint.md](Lint.md)：`--lint`/`--check` 模式与规则说明。
- 机器可读清单：`obrc --print-options`、`obrc --capabilities`。
- 错误/规则查询：`obrc --explain CODE`、`obrc --list-rules`。

## 1. 调用语法（EBNF）

```ebnf
invocation       = "obrc" , { token } ;
token            = "--" | option | positional ;
option           = long-option | short-option ;
long-option      = "--" , long-name , ( "=" , value | [ value ] ) ;
short-option     = short-name , [ value ] ;        (* 取值使用下一个 argv token；不支持 -oFILE 粘连 *)
positional       = argument ;                      (* 首字符不是 "-"，或位于 "--" 之后 *)
long-name        = letter , { letter | digit | "-" } ;
short-name       = "-" , ( letter | long-legacy-name ) ;
value            = any-argv-string ;

(* "--" 之后的全部 token 都按位置参数（输入文件）处理，不再识别选项。 *)

(* 查询动作（独占使用；可与格式类选项一起使用，但多个查询互相冲突）： *)
query            = "--help" | "-h" | "--version" | "-V"
                 | "--print-options" | "--capabilities"
                 | "--list-rules" | "--explain" , code ;
```

选项取值形式：

- 长选项支持 `--option value` 与 `--option=value`（例如 `--output out.zbin`、`--output=out.zbin`、`--heap-bytes=2097152`）。
- 既有单横线选项保持原拼写与原分隔形式（`-o FILE`、`-I DIR`、`-version 1|2`、`-module-name NAME` 等）。它们也可通过新增长别名 `--output`、`--include`、`--language-version`、`--module-name` 等使用。
- 不接受取值的开关写 `--flag=value` 会报 `CLI003`。
- 需要取值的选项缺少取值（末尾或 `--option=` 空值）报 `CLI002`。
- 未知的 `-`/`--` 选项报 `CLI001`；不以 `-` 开头的 token 都作为输入文件；以 `-` 开头的文件名请在前面加 `--`。

重复与冲突规则：

| 类别 | 规则 |
|---|---|
| 标量选项（`-o`、`--backend`、`--mode`、`--color`、`--progress`、`--log-level`、`--diagnostic-format`、`-version`、`-slot`、`-module-*` 等） | 后者覆盖前者（last-wins）。 |
| 列表选项（`-I/--include`、`-public-header/--public-header`、位置输入） | 按出现顺序累积。 |
| 开关选项（`-shared`、`--legacy`、`-zbin` 等） | 幂等（重复写等价于写一次）。 |
| `--mode` / `--backend` 重复 | 最后的取值生效；但显式的 `--legacy` 与 `-zbin/-zcp3/--backend=zcp3` 同时存在仍保留旧冲突错误（退出码 1，旧文本）。 |
| 互斥/适用范围冲突 | 新增长选项冲突报 `CLI004`（退出码 2）；旧有组合校验（例如 `-zbin -c -shared`、`--legacy -zbin`）保留原错误文本与退出码 1。 |

## 2. 模式（`--mode` 与兼容旧开关）

| 模式 | 等价旧开关 | 产物 | 说明 |
|---|---|---|---|
| `compile`（默认） | 无 | 可执行映像（ZCP3 默认 ZBIN kind=1） | 需要 `-o/--output`。 |
| `object` | `-c` | 可链接对象（ZCP3 默认 ZBIN kind=4） | 可省略 `-o`，默认把输入 `.obr` 改为 `.zlo`；`-c -S` 保留旧源码对象路径。 |
| `shared` | `-shared` | 动态库（ZBIN kind=2，旧后端 ZPB1） | ZCP3 下写出 `.zdll` 与 `.obrmeta` 侧车（`--module-*` 可定制）。 |
| `driver` | `-driver` / `--driver` | 驱动映像（仅 ZBIN/ZCP3，kind=3） | 不能与 `-c`/`-shared` 同用。 |
| `lint` | `--lint` / `--check` | 不产出文件 | 只做 parse/resolve/sema + 保守 lint；详见 [Lint.md](Lint.md)。 |

`--mode` 与旧模式开关混用但表达同一模式（例如 `--mode=object -c`）允许；表达不同模式（例如 `--mode=shared -c`）报 `CLI004`。`--mode=lint` 不能与 `-o/--output`、`-c`、`-shared`、`-driver`、`-S`、`-zap`、`-pie`、`-flat`、`--guest-panic`、`--bit-address-memory`、`--zcp3-opt`、`--no-zcp3-opt`、`--heap-bytes`、`-const-base`、`-static-base` 或非零 `-slot` 同用。

## 3. 后端（`--backend` 与兼容旧开关）

| 后端 | 选择方式 | 协议/格式 | 说明 |
|---|---|---|---|
| `zcp3`（默认） | 默认、`-zbin`、`-zcp3`、`--zbin`、`--zcp3`、`--backend=zcp3` | ZBIN v1 / ZCP3（16 字节指令、64 寄存器） | 支持全部当前语言特性（closure、float32/long double、tuple/Option/Result、complex/fixed/vector、inline array、span values、T**、namespace/using 等）。 |
| `legacy` | `-legacy`、`--legacy`、`--backend=legacy` | 旧 ZPB1/ZNB1/ZLO1/ZLA1 后端 | 保留旧后端全部语义与 `-slot/-pie/-flat/-S/-zap/-const-base/-static-base` 布局选项；新语言特性按旧规则拒绝。 |
| `auto` | `--backend=auto` | 默认 ZCP3 | 等价于未传 `--backend`。 |

显式 `--legacy` 与 `-zbin/-zcp3` 同时使用保持旧错误文本 `-legacy/--legacy 不能与 -zbin/-zcp3 同时使用`，退出码 1。

## 4. 选项总表

“值”为 `-` 表示开关；`=value` 形式对表中所有带值长选项可用。除特别注明外所有选项在 compile/object/shared/driver/lint 中按模式适用规则生效（lint 的冲突见上）。

### 4.1 输入、输出与通用

| 选项 / 别名 | 值 | 重复 | 默认 | 说明 |
|---|---|---|---|---|
| `--output`, `-o` | FILE | last-wins | 无 | 输出文件路径；对象模式可省略（默认 `<输入>.zlo`）。旧 `-o *.zap` 行为保留。 |
| `--include`, `-I` | DIR | append | 无 | 模块头搜索目录；可重复给出。 |
| `--language-version`, `-version` | `1` \| `2` | last-wins | `2` | 源文件未写 `#VERSION` 时采用的语言版本；不得低于源文件 `#VERSION`。注意 `-version` 是语言版本，`--version`/`-V` 才是编译器版本查询。 |
| `--mode` | `compile`\|`object`\|`shared`\|`driver`\|`lint` | last-wins | `compile` | 选择工作模式（见第 2 节）。 |
| `--backend` | `auto`\|`zcp3`\|`legacy` | last-wins | `auto` | 选择后端（见第 3 节）。 |
| `--shared`, `-shared` | — | idempotent | off | 动态库模式。 |
| `--driver`, `-driver` | — | idempotent | off | ZBIN 驱动映像模式。 |
| `--compile-only`, `-c` | — | idempotent | off | 对象模式；一次一个主 `.obr`。 |
| `--source-object`, `-S` | — | idempotent | off | 仅配合 `-c` 的源码级对象（旧 ZLO1），跳过代码生成。 |
| `--public-header`, `-public-header` | MODULE | append | 无 | 为 `-c` 附加公开头模块。 |
| `--debug`, `-debug` | — | idempotent | off | 写调试侧车（ZBIN `.debug`）或旧后端 `.debug` 对照表。 |
| `--pie`, `-pie` | — | idempotent | off | 旧后端可重定位布局（需 `-slot 0`）；ZCP3 接受为兼容无操作（仍校验参数范围）。 |
| `--flat`, `-flat` | — | idempotent | off | 旧后端任务窗口布局；ZCP3 接受为兼容无操作。 |

### 4.2 旧后端专用/兼容布局

| 选项 / 别名 | 值 | 说明 |
|---|---|---|
| `--legacy`, `-legacy` | — | 选择旧 ZPB1/ZNB1/ZLO1 后端。 |
| `--zap`, `-zap` | — | 旧后端写出 `.zap` 文本对照；ZBIN 下报错（请用 `-debug`）。 |
| `--no-block-lower`, `-no-block-lower` | — | 旧后端标量降级开关（不改变旧后端语义）。 |
| `--slot`, `-slot` | 0..`kMaxCompilerSlot`（当前 15） | 旧后端核心槽；ZCP3 接受 `0..15` 作为构建兼容参数但不改变映像地址。越界/非数字保持旧校验文本与退出码 1。 |
| `--const-base`, `-const-base` | 非负十进制 ≤ 1073741824 | 旧布局常量区基址；ZBIN 下报旧冲突错误（用 `--legacy`）。提供时人类模式保留旧 stderr 提示 `[obrc] const-base=...`。 |
| `--static-base`, `-static-base` | 非负十进制 ≤ 1073741824 | 仅旧后端 `-c` 对象布局静态区基址。 |
| `--module-name`, `-module-name` | NAME | 动态库模块名元数据侧车（ZBIN 与旧 `-shared` 均适用）。 |
| `--module-version`, `-module-version` | `X.Y.Z` | 动态库模块版本元数据侧车，默认 `0.0.0`。 |
| `--module-abi`, `-module-abi` | 非负整数 ≤ 当前模块 ABI | 动态库模块 ABI 元数据侧车，默认当前 ABI（1）。 |

### 4.3 ZCP3/ZBIN 专用

| 选项 | 值 | 说明 |
|---|---|---|
| `--zbin`, `-zbin` / `--zcp3`, `-zcp3` | — | 显式选择 ZBIN/ZCP3（当前默认）；与 `--legacy` 互斥。 |
| `--guest-panic`, `-guest-panic` | — | ZBIN 完整编译启用 guest panic 路径；仅完整可执行/动态库编译可用。 |
| `--heap-bytes` | 十进制整数 | ZBIN 堆大小，须为 4096 倍数且在 `1048576..536870912`，默认 `1048576`。 |
| `--bit-address-memory` | — | ZBIN 系统映像按机器位地址内存语义编译。 |
| `--zcp3-opt`, `-zcp3-opt` | — | 启用 ZCP3 可达性函数剪枝与局部指令优化（默认开启；幂等）。 |
| `--no-zcp3-opt`, `-no-zcp3-opt`, `--no-opt`, `-no-opt` | — | 关闭 ZCP3 可达性与指令优化，恢复优化前代码形状，用于 A/B 对拍与排障；`--legacy` 下与上述显式优化开关一样报错。 |

ZCP3 优化默认对可执行/驱动/共享映像做可达性剪枝与指令级优化；`-c` 对象为兼容旧 `keepAll_` 保留全部可发射函数，但仍执行指令级优化。设计、安全边界与实测见 [Zcp3Optimization.md](Zcp3Optimization.md)。

### 4.4 诊断、进度、日志与颜色

| 选项 / 别名 | 值 | 默认 | 说明 |
|---|---|---|---|
| `--diagnostic-format` | `human` \| `json` | `human` | `json` 在 stderr 输出单行 `obr-diagnostics` JSON 文档（见 Diagnostics.md）。 |
| `--color` | `auto` \| `always` \| `never` | `auto` | 人类可读诊断/进度/日志的颜色。`auto` 仅在目标为 TTY 且未设 `NO_COLOR`/`TERM=dumb` 时启用；JSON 永远无 ANSI。 |
| `--quiet`, `-q` | — | off | 抑制进度与日志（诊断与显式 `--timings` 仍输出；诊断只输出错误/warning）。 |
| `--verbose`, `-v` | — | off | 未显式覆盖时启用 `info` 日志与 `plain` 进度。 |
| `--log-level` | `error`\|`warn`\|`info`\|`debug`\|`trace` | `warn` | 日志最低级别；默认 `warn` 下产品层不打印额外日志，保持旧输出契约。 |
| `--progress` | `auto`\|`always`\|`never`\|`plain`\|`json` | `auto` | 阶段进度。`auto` 仅在 stderr 为 TTY（且未指定 `--log-file`）时输出 plain 进度；`json` 输出 JSONL 事件。 |
| `--timings` | — | off | 输出结构化 `obr-timings` JSON。人类诊断模式下在 stderr 末尾输出一行；JSON 诊断模式下嵌入诊断文档的 `timings` 字段。 |
| `--log-file` | FILE | 无 | 把进度/日志事件写入文件（而不是 stderr）；诊断仍写 stderr。文件不可写时退出码 1。 |

### 4.5 Lint 与查询

| 选项 / 别名 | 值 | 说明 |
|---|---|---|
| `--lint`, `--check` | — | 进入 lint 模式（等价 `--mode=lint`），不产出映像/对象。 |
| `--deny-warnings`, `-Werror` | — | lint 模式存在 warning 时退出码 1（默认 warning 不阻断）。 |
| `--help`, `-h` | — | 向 stdout 输出分组帮助并退出 0。 |
| `--version`, `-V` | — | 向 stdout 输出版本/后端/协议能力并退出 0。 |
| `--print-options` | — | 向 stdout 输出 `obr-options` JSON（完整选项/别名/取值/默认值/退出码）。 |
| `--capabilities` | — | 向 stdout 输出 `obr-capabilities` JSON（版本、后端、语言版本、协议、诊断/进度/timings/lint 能力）。 |
| `--list-rules` | — | 向 stdout 输出 lint 规则列表；`--diagnostic-format=json` 时输出 `obr-lint-rules` JSON。 |
| `--explain` | CODE | 向 stdout 输出错误/规则文档、示例和修复建议；`--diagnostic-format=json` 时输出 `obr-explain` JSON。未知码报 `CLI006` 退出 2。 |

查询类选项（`--help/--version/--print-options/--capabilities/--list-rules/--explain`）不能同时给出多个（报 `CLI004` 退出 2）；它们不需要输入文件，成功时只写 stdout，stderr 为空。

## 5. stdout / stderr / 文件契约

- **stdout 只承载数据**：查询结果（帮助/版本/选项/能力/规则/解释）。编译、对象、共享库、驱动、lint 模式默认 stdout 为空；唯一保留的旧例外是模块清单 `zdll` 行（`zdll <模块> <相对路径>`），旧测试和构建脚本依赖该行，保持原样。
- **诊断永远写 stderr**（人类格式或单个 JSON 文档，见 Diagnostics.md），不写 stdout。
- **进度、日志、timings** 写 stderr 或由 `--log-file` 指定的文件；绝不写 stdout。
- **缓冲与原子性**：产品支持层在内存中缓冲输出，命令结束时一次性 flush；错误路径不会留下半行或把日志/进度/诊断交错到 stdout。`--log-file` 写入失败会报错并返回非零。
- **JSON 诊断模式**：`--diagnostic-format=json` 成功或失败都在 stderr 输出恰好一行 `obr-diagnostics` JSON 文档；若显式启用进度/日志（`--progress=...`/`--verbose`/`--log-level`），`obr-progress`/`obr-log` 也以 JSONL 行输出在最终诊断文档行之前，stderr 整体保持 JSONL；`--timings` 在 JSON 诊断模式下嵌入该文档，不额外输出第二份 timings。
- **TTY 默认安静**：未显式要求日志/进度且 stderr 不是 TTY 时，成功编译不产生额外 stderr；`--color=auto` 在管道/重定向下关闭颜色。
- **退出码**：

| 退出码 | 含义 | 说明 |
|---|---|---|
| `0` | 成功 | 编译/lint 无 error（lint 允许 warning，除非 `--deny-warnings`）；查询成功。 |
| `1` | 编译/诊断/IO/旧选项校验错误 | 现有 `obrc` 的运行时/语义/IO/旧单横线参数校验错误；lint 有 error 或 `--deny-warnings` 且存在 warning；自检失败。 |
| `2` | 用法/新 CLI 选项错误 | 缺少输入或必需输出（人类模式向 stderr 打印帮助）、未知选项 `CLI001`、缺值 `CLI002`、非法取值 `CLI003`、新选项冲突 `CLI004`、缺少用法 `CLI005`、未知 explain 码 `CLI006`。 |

> 兼容性说明：旧单横线选项的数值校验（`-slot`/`-version`/`--heap-bytes`/`-module-*`/`-const-base`/`-static-base`）保持原错误文本与退出码 1；旧后端冲突文本与退出码 1 也保留。新增结构化诊断可在 `--diagnostic-format=json` 或 `--explain` 中引用对应 `CLI003`/`CLI004` 码。

## 6. 帮助与机器可读输出

`obrc --help` 按“用法/标准模式/后端选择/通用选项/诊断日志/查询/退出码”分组。`--version` 示例：

```text
obrc 1.0.0
backend: zcp3 (default), legacy
protocol: ZBIN v1 / ZCP3 (16-byte instructions); legacy ZPB1/ZNB1/ZLO1/ZLA1
protocol-capabilities: protocols=20 formats=5 image-header-bytes=64 zbin-kinds=executable,shared,driver,object,archive
language-version: 1, 2 (default 2)
diagnostics: human, json (schema obr-diagnostics v1)
```

`obrc --print-options` 顶层字段：

```json
{
  "schema": "obr-options",
  "version": 1,
  "compiler": {"name": "obrc", "version": "1.0.0"},
  "syntax": {"longOptionValueForms": ["--option value", "--option=value"], "optionTerminator": "--", "scalarRepeat": "last-wins", "listRepeat": "append", "flagRepeat": "idempotent"},
  "options": [
    {"name": "--output", "canonical": "output", "aliases": ["-o"], "kind": "value", "takesValue": true,
     "metavar": "FILE", "repeatable": false, "choices": [], "default": null, "description": "..."}
  ],
  "exitCodes": [{"code": 0, "meaning": "success"}]
}
```

`obrc --capabilities` 顶层字段：`schema=obr-capabilities`、`version=1`、`compiler`、`languageVersions`、`defaultLanguageVersion`、`backends`（含 `id/default/protocol/aliases/features`）、`modes`、`protocols`、`diagnostics`（含 `schema/version/recordSchema/formats/fields/codes`，`codes` 列出全部稳定错误/规则码）、`progress`、`logging`、`timings`、`lint`（含规则码表）、`queries`、`docs`。完整输出以命令结果为准，字段向后兼容扩展。

## 7. 示例

```powershell
# 默认 ZCP3/ZBIN 编译；长选项与 = 形式
obrc app.obr -I include --output=build/app.zbin

# 关闭 ZCP3 优化做 A/B 对照
obrc app.obr --no-zcp3-opt -o build/app-noopt.zbin

# 对象 + 分离编译头
obrc --mode=object module.obr --include=include --output=build/module.zlo

# 旧后端行为保持不变（ZAP 对照 + 槽 0）
obrc app.obr --legacy -zap -slot 0 -I lib -o build/app

# 重复标量 last-wins：最终写 second.zbin
obrc app.obr -o first.zbin --output=second.zbin

# "--" 终止选项解析，允许以 - 开头的文件名
obrc -o build/app.zbin -- -odd-name.obr

# 机器可读诊断 + 阶段进度 + timing
obrc app.obr -o build/app.zbin --diagnostic-format=json --progress=json --timings --log-level=info

# lint 与规则文档
obrc --lint app.obr --diagnostic-format=json
obrc --list-rules
obrc --explain LINT001

# 查询
obrc --version
obrc --capabilities
obrc --print-options
```

## 8. 参数错误示例

```text
$ obrc app.obr --bogus -o out.zbin
error[CLI001]: 未知选项 '--bogus'
  help: 使用 --help 查看用法，或 --print-options 获取完整选项表；文件名以 - 开头时可用 -- 终止选项解析
  doc: Compiler/ObrCompiler/docs/Diagnostics.md#CLI001
（退出码 2，stdout 为空）

$ obrc app.obr --output
error[CLI002]: 选项 '--output' 缺少取值
（退出码 2）

$ obrc app.obr --backend=foo -o out.zbin
error[CLI003]: 选项 '--backend' 的取值 'foo' 非法；可选: auto|zcp3|legacy
（退出码 2）

$ obrc --lint app.obr -o out.zbin
error[CLI004]: --lint/--check 不产出映像或对象，不能与这些代码生成/输出选项同用: -o/--output
（退出码 2）
```

完整错误码表见 [Diagnostics.md](Diagnostics.md)。
