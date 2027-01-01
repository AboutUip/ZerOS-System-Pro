# Obr 命令行

本文说明 ZCP3/ZBIN 的常用选项，这是唯一执行目标。未登记的选项、其他目标值以及不符合 ZBIN 格式的链接输入会被拒绝。构建与可直接执行的示例见 [README](../README.md)。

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
short-name       = "-" , ( letter | long-name ) ;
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
| 标量选项（`-o`、`--mode`、`--color` 等） | 后者覆盖前者。 |
| 列表选项（`-I`、`--public-header`、位置输入） | 按出现顺序累积。 |
| 开关选项 | 重复写等价于写一次。 |

## 2. 模式

| 模式 | 等价开关 | 产物 | 说明 |
|---|---|---|---|
| `compile`（默认） | 无 | 可执行映像（ZCP3 默认 ZBIN kind=1） | 需要 `-o/--output`。 |
| `object` | `-c` | 可链接对象（ZCP3 默认 ZBIN kind=4） | 可省略 `-o`，默认把输入 `.obr` 改为 `.zlo`。 |
| `shared` | `-shared` | 动态库（ZBIN kind=2） | 按 `-o` 路径写映像与 `.obrmeta` 侧车（`--module-*` 可定制）。 |
| `driver` | `-driver` / `--driver` | 驱动映像（仅 ZBIN/ZCP3，kind=3） | 不能与 `-c`/`-shared` 同用。 |
| `lint` | `--lint` / `--check` | 不产出文件 | 只做 parse/resolve/sema + 保守 lint；详见 [Lint.md](Lint.md)。 |

`--mode` 与表达同一模式的开关可同时出现；表达不同模式时报 `CLI004`。lint 拒绝输出、堆、入口及优化选项。

## 3. 编译与链接

`obrc` 默认编译进程映像。`--freestanding` 用在无参数的固件、内核入口或其入口对象上，详见 [入口 ABI](Zcp3Entry.md)。未给 `-o` 时，仅 `-c` 自动推导 `.zlo` 文件名。`-shared` 在指定输出路径旁写同名 `.obrmeta`。

```text
obrar r LIB.zla OBJ.zlo [OBJ.zlo ...] [--sort input|name] [--debug]
obrar t LIB.zla
obrld ROOT.zlo [OBJ.zlo|LIB.zla ...] [-shared|-driver] [--entry NAME] [--stack BYTES] [-debug] -o FILE
```

归档成员名取输入文件的基本名，不能重复；`--debug` 要求各成员的 `.debug` 存在。归档列表按成员顺序给出名称和字节数。链接器要求至少一个根对象，静态导入必须解析；使用 `--dynamic-module NAME` 可重复指定允许的动态模块。`--entry` 默认 `main`，栈默认 65536 字节，显式大小须为正且是 16 的倍数。共享库没有进程入口。

Windows 命令行由 UTF-16 转到 UTF-8，`-I`、源码、模块清单、旁路文件及 `-o` 可使用 Unicode 路径；路径含空格时按 shell 规则引用。输出目录需预先创建。

### 模块解析与计时

`--timings` 中的 `resolve` 包括头文件搜索、版本选择、清单展开、别名处理、声明匹配和函数可见性计算。`parse` 记录命令行源文件的解析；清单追加源码的解析时间计入 `resolve`。`total_ms` 由编译器进程内计时，外部计时还会包含进程启动与退出。

一次编译内会复用文件探测、头文件和清单的结果。请在编译开始前写完输入文件。下一次调用会重新读取源码和清单，不需要清理持久缓存。新加入的源码目录会触发候选重查，新增依赖约束也会重新参与选版。相同文件通过多个 `-I` 路径、硬链接或目录链接出现时只选取一次，沿用最先发现的路径。不同文件即使内容相同也须分别参与选版。同一搜索目录内的平铺头和目录头同时存在时仍报歧义。

### 标准库的静态和动态导入

导入 `obr.text.num` 时，编译器从标准库搜索目录找 `obr/text/num.mr`，并按相邻清单的 `impl` 加入实现。例如把以下源保存为 `number.obr`：

```obr
import obr.text.num;

deRfun main(): int {
  return obr::num::text(12L) == "12" ? 0 : 1;
}
```

以下是直接调用共享库的 `output.obr`。`#DYN` 保留没有源码实现的带模块名函数引用；`zdll` 清单行记录相对路径，不把库映像链接进程序。`obr::print::text` 不补换行，`flush` 将字节写到继承的描述符 1，两者返回 0 或负状态。

```obr
#DYN
import obr.sys.print;

deRfun main(): int {
  if (obr::print::text("ready\n") != 0L) { return 1; }
  return obr::print::flush() == 0L ? 0 : 1;
}
```

把两个示例放在临时目录，在该目录用仓库默认编译器（`Compiler/ObrCompiler/obrc`，Windows 为 `obrc.exe`）分别运行：

```text
obrc number.obr -o number.zbin
obrc output.obr -o output.zbin
```

第二个程序运行时需要客机的 `/lib/obr.sys.print.zdll`。应用可以改用 `import obr.sys.stdout;` 和 `obr::stdout`：清单会静态加入包装器，由包装器自身的 `#DYN` 导入同一个共享库。库文件由默认客机构建发布。查看模块声明与单位约定：[Obr 标准库技能](../../../Documents/Skills/ObrLibrary/SKILL.md)。

## 4. 选项

### 4.1 输入、输出与通用

| 选项 / 别名 | 值 | 重复 | 默认 | 说明 |
|---|---|---|---|---|
| `--output`, `-o` | FILE | last-wins | 无 | 输出文件路径；对象模式可省略（默认 `<输入>.zlo`）。 |
| `--include`, `-I` | DIR | append | 无 | 模块头搜索目录；可重复给出。 |
| `--language-version`, `-version` | `1` \| `2` | last-wins | `2` | 源文件未写 `#VERSION` 时采用的语言版本；不得低于源文件 `#VERSION`。注意 `-version` 是语言版本，`--version`/`-V` 才是编译器版本查询。 |
| `--mode` | `compile`\|`object`\|`shared`\|`driver`\|`lint` | last-wins | `compile` | 选择工作模式（见第 2 节）。 |
| `--shared`, `-shared` | — | idempotent | off | 动态库模式。 |
| `--driver`, `-driver` | — | idempotent | off | ZBIN 驱动映像模式。 |
| `--compile-only`, `-c` | — | idempotent | off | 对象模式；一次一个主 `.obr`。 |
| `--debug`, `-debug` | — | idempotent | off | 写调试侧车（ZBIN `.debug`）。 |

### 4.2 动态库元数据

| 选项 | 值 | 说明 |
|---|---|---|
| `--module-name`, `-module-name` | NAME | 动态库模块名元数据侧车。 |
| `--module-version`, `-module-version` | `X.Y.Z` | 动态库模块版本元数据侧车，默认 `0.0.0`。 |
| `--module-abi`, `-module-abi` | 非负整数 ≤ 当前模块 ABI | 动态库模块 ABI 元数据侧车，默认当前 ABI（1）。 |

### 4.3 ZCP3/ZBIN 专用

| 选项 | 值 | 说明 |
|---|---|---|
| `--freestanding` | — | 禁用进程启动和退出，仅用于可执行映像和对象。 |
| `--public-header`, `-public-header` | 模块名 | `-c` 时显式加入公开头，可重复。 |
| `--no-block-lower`, `-no-block-lower` | — | 禁用从标量循环到块指令的降级。 |
| `--heap-bytes` | 十进制整数 | ZBIN 堆大小，须为 4096 倍数且在 `1048576..536870912`，默认 `1048576`。 |
| `--zcp3-opt`, `-zcp3-opt` | — | 启用 ZCP3 可达性函数剪枝与局部指令优化（默认开启；幂等）。 |
| `--no-zcp3-opt`, `-no-zcp3-opt`, `--no-opt`, `-no-opt` | — | 关闭 ZCP3 可达性与指令优化，恢复优化前代码形状，用于 A/B 对拍与排障。 |

ZCP3 优化默认对可执行/驱动/共享映像做可达性剪枝与指令级优化；`-c` 对象 保留全部可发射函数，但仍执行指令级优化。设计、安全边界与实测见 [Zcp3Optimization.md](Zcp3Optimization.md)。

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

- **stdout 只承载数据**：查询结果（帮助/版本/选项/能力/规则/解释）。编译、对象、共享库、驱动、lint 模式默认 stdout 为空；例外是模块清单 `zdll` 行（`zdll <模块> <相对路径>`）。
- **诊断永远写 stderr**（人类格式或单个 JSON 文档，见 Diagnostics.md），不写 stdout。
- **进度、日志、timings** 写 stderr 或由 `--log-file` 指定的文件；绝不写 stdout。
- **缓冲与原子性**：产品支持层在内存中缓冲输出，命令结束时一次性 flush；错误路径不会留下半行或把日志/进度/诊断交错到 stdout。`--log-file` 写入失败会报错并返回非零。
- **JSON 诊断模式**：`--diagnostic-format=json` 成功或失败都在 stderr 输出恰好一行 `obr-diagnostics` JSON 文档；若显式启用进度/日志（`--progress=...`/`--verbose`/`--log-level`），`obr-progress`/`obr-log` 也以 JSONL 行输出在最终诊断文档行之前，stderr 整体保持 JSONL；`--timings` 在 JSON 诊断模式下嵌入该文档，不额外输出第二份 timings。
- **TTY 默认安静**：未显式要求日志/进度且 stderr 不是 TTY 时，成功编译不产生额外 stderr；`--color=auto` 在管道/重定向下关闭颜色。
- **退出码**：

| 退出码 | 含义 | 说明 |
|---|---|---|
| `0` | 成功 | 编译/lint 无 error（lint 允许 warning，除非 `--deny-warnings`）；查询成功。 |
| `1` | 编译/诊断/IO/生成选项校验错误 | 现有 `obrc` 的运行时/语义/IO/单横线参数校验错误；lint 有 error 或 `--deny-warnings` 且存在 warning；自检失败。 |
| `2` | 用法/新 CLI 选项错误 | 缺少输入或必需输出（人类模式向 stderr 打印帮助）、未知选项 `CLI001`、缺值 `CLI002`、非法取值 `CLI003`、新选项冲突 `CLI004`、缺少用法 `CLI005`、未知 explain 码 `CLI006`。 |

## 6. 帮助与机器可读输出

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
