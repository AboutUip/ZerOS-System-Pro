# Obr 编译器诊断、进度、日志与错误码规范

本文档固定 `obrc` 的机器可读输出格式（诊断文档、进度事件、日志事件、timings）、人类可读兼容契约，以及稳定错误码/规则码目录。所有输出由 `src/support/` 的独立支持层统一缓冲与路由：诊断写 stderr，进度/日志/timings 写 stderr 或 `--log-file` 文件，stdout 只承载数据，绝不混入诊断或进度。

## 1. 人类可读（`--diagnostic-format=human`，默认）

- 旧编译/前端/语义/模块/IO/后端错误保持原文本：stderr 输出原始错误消息（与旧 `obrc` 一致，不加前缀），退出码保持原约定。
- 新增结构化诊断（参数解析、lint 等）格式为：

```text
<file>:<line>[:<column>]: <severity>[<CODE>]: <message>
  note: <可选说明>
  help: <可选修复建议>
  doc: <可选文档路径#锚点>
```

无文件位置时省略 `file:line: ` 前缀（例如参数错误只为 `error[CLI001]: ...`）。`severity` 为 `error` / `warning` / `note` / `info`。

- `--color=auto|always|never` 只影响人类可读输出：`auto` 在目标不是 TTY、设置了 `NO_COLOR` 或 `TERM=dumb` 时关闭；`always` 输出 ANSI SGR；JSON 模式永不包含 ANSI。
- 缺少输入/必需输出时，人类模式按旧行为向 stderr 打印帮助文本并返回退出码 2（结构化记录标记为 `suppressHuman`，不会额外多打一行）。

旧错误的人类输出逐字兼容是硬约束；机器可读改进通过 `--diagnostic-format=json` 提供。

## 2. 机器可读诊断（`--diagnostic-format=json`）

`--diagnostic-format=json` 在 **stderr** 输出恰好一行 UTF-8 JSON 文档（以换行结束），成功和失败都输出；stdout 仍只承载数据。文档 `schema` 为 `obr-diagnostics`，`version` 当前为 `1`。

若同时显式启用了进度/日志（`--progress=always/plain/json`、`--verbose` 或 `--log-level` 高于默认 `warn`），则这些事件在 JSON 诊断模式下也统一以 JSONL（`obr-progress`/`obr-log`）输出在最终 `obr-diagnostics` 文档行之前，stderr 整体可按 JSONL 解析；`--diagnostic-format=json` 单独使用（默认 `auto` 进度在非 TTY 关闭、默认 `warn` 无日志）时 stderr 恰好只有一行 JSON 文档。

```json
{
  "schema": "obr-diagnostics",
  "version": 1,
  "success": false,
  "exit_code": 1,
  "compiler": {"name": "obrc", "version": "1.0.0"},
  "backend": "zcp3",
  "mode": "compile",
  "diagnostics": [
    {
      "schema": "obr-diagnostic",
      "version": 1,
      "code": "SEMA001",
      "severity": "error",
      "stage": "sema",
      "message": "bad.obr:2: main: 不能把 string 赋给 long",
      "file": "bad.obr",
      "line": 2,
      "column": null,
      "endLine": null,
      "endColumn": null,
      "notes": [],
      "help": "显式转换到目标类型，或修正声明的类型；查看诊断中的要求类型与实际类型。",
      "doc": "Compiler/ObrCompiler/docs/Diagnostics.md#SEMA001"
    }
  ]
}
```

（实际输出为紧凑单行 JSON；上面为了可读性展开。）

### 2.1 `obr-diagnostics` 文档字段

| 字段 | 类型 | 说明 |
|---|---|---|
| `schema` | string | 固定 `"obr-diagnostics"`。 |
| `version` | integer | 文档 schema 版本，当前 `1`。 |
| `success` | boolean | `exit_code == 0` 时为 `true`。 |
| `exit_code` | integer | 进程退出码（0/1/2）。 |
| `compiler` | object | `{name, version}`。 |
| `backend` | string | 实际后端 `"zcp3"` 或 `"legacy"`。 |
| `mode` | string | `compile` / `object` / `shared` / `driver` / `lint`。 |
| `diagnostics` | array | 诊断记录数组（可为空；顺序稳定，lint 按文件/行/码排序）。 |
| `timings` | object | 仅当给出 `--timings` 时存在，内容为 `obr-timings` 对象（见第 3 节）。 |

### 2.2 诊断记录字段（`schema="obr-diagnostic"`, `version=1`）

| 字段 | 类型 | 可空 | 说明 |
|---|---|---|---|
| `schema` | string | 否 | `"obr-diagnostic"`。 |
| `version` | integer | 否 | 记录 schema 版本，当前 `1`。 |
| `code` | string | 否 | 稳定诊断码，见第 6 节码表。 |
| `severity` | string | 否 | `error` \| `warning` \| `note` \| `info`。 |
| `stage` | string | 否 | 产生诊断的流水线阶段：`cli`、`parse`、`resolve`、`sema`、`lower`、`emit`、`validate`、`link`、`lint`。 |
| `message` | string | 否 | 人类可读消息。旧错误保留原始完整消息（含可能的位置前缀）。 |
| `file` | string | 是（null） | 源文件/输入路径；无法定位时为 `null`。 |
| `line` | integer | 是（null） | 1 起始行号。 |
| `column` | integer | 是（null） | 1 起始列号；当前主要诊断不提供列号时为 `null`。 |
| `endLine` | integer | 是（null） | 结束行；保留字段，当前多为 `null`。 |
| `endColumn` | integer | 是（null） | 结束列；保留字段，当前多为 `null`。 |
| `notes` | array<string> | 否 | 附加说明列表（无则为 `[]`）。 |
| `help` | string | 是（null） | 修复建议。 |
| `doc` | string | 是（null） | 文档定位，例如 `Compiler/ObrCompiler/docs/Diagnostics.md#SEMA001` 或 `.../Lint.md#LINT001`。 |

JSON 字符串为 UTF-8，控制字符按 JSON 规则转义。无法从旧错误消息提取位置时 `file`/`line` 为 `null`，`message` 仍保留完整原始消息。

## 3. 进度、日志与 timings

### 3.1 阶段进度

进度/日志通道：stderr，或 `--log-file FILE` 指定的文件。`--progress` 取值：

| 值 | 行为 |
|---|---|
| `auto`（默认） | 仅当 stderr 是 TTY 且未指定 `--log-file` 时输出人类 plain 进度；管道/重定向/静默时关闭，不污染旧测试与脚本。 |
| `always` / `plain` | 总是输出人类可读阶段行到进度通道。 |
| `never` | 关闭进度（显式 `--log-level` 的日志仍可单独输出）。 |
| `json` | 输出 JSONL 进度/日志事件到进度通道（即使非 TTY）。 |

阶段来自实际流水线：编译为 `parse` → `resolve` → `sema` → `lower` → `emit` → `validate`；lint 模式为 `parse` → `resolve` → `lint` → `sema`（lint 在 Sema 折叠常量前分析 AST，避免 `const` 引用被替换后产生未使用误报；Sema 仍完成全部类型/语义验证）。失败时当前阶段以 `failed` 记录。

人类 plain 示例：

```text
[obrc] parse: start
[obrc] parse: ok (0.519 ms)
[obrc] resolve: start
[obrc] resolve: ok (0.142 ms)
```

JSON 事件（`--progress=json`），每行一个紧凑 JSON 对象（JSONL），`schema="obr-progress"`、`version=1`：

```json
{"schema":"obr-progress","version":1,"event":"stage","stage":"parse","status":"start","elapsed_ms":0.000}
{"schema":"obr-progress","version":1,"event":"stage","stage":"parse","status":"ok","elapsed_ms":0.519}
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `schema` | string | `"obr-progress"`。 |
| `version` | integer | `1`。 |
| `event` | string | 固定 `"stage"`。 |
| `stage` | string | 阶段名。 |
| `status` | string | `start` / `ok` / `failed`。 |
| `elapsed_ms` | number | 毫秒，保留 3 位小数；`start` 为 `0.000`，结束事件为该阶段耗时。 |
| `message` | string | 可选，失败/补充消息时存在。 |

### 3.2 日志与 `--log-level`

级别从低到高：`error`（0）、`warn`（1）、`info`（2）、`debug`（3）、`trace`（4）。默认 `warn`，产品层默认不输出额外日志，从而保持旧 `obrc` 成功时 stderr 为空的契约。`--log-level=info/debug/...` 显式开启对应级别日志；`--verbose` 在未显式指定 `--log-level` 时设为 `info` 并在未显式指定 `--progress` 时设为 `plain`；`--quiet` 抑制所有日志和进度（诊断与显式 `--timings` 仍输出）。

日志通道与进度相同（stderr 或 `--log-file`；`--diagnostic-format=json` 时诊断仍写 stderr，不与日志混在一起）。`--progress=json` 时日志也使用 JSONL：

```json
{"schema":"obr-log","version":1,"level":"info","message":"compile backend=zcp3 mode=compile inputs=1"}
```

字段：`schema="obr-log"`、`version=1`、`level`（`error|warn|info|debug|trace`）、`message`。非 JSON 进度模式下人类日志格式为 `[obrc] <level>: <message>`（可着色）。实际会输出 `info`（编译/lint 配置、resolve 统计、写出/校验完成）与 `debug`（每个源文件解析完成、降级完成、语义分析通过等）日志。

### 3.3 `--timings` 与 `obr-timings`

`--timings` 收集各阶段耗时并输出结构化 JSON：

```json
{"schema":"obr-timings","version":1,"total_ms":1.861,"stages":[{"stage":"parse","status":"ok","elapsed_ms":0.519},{"stage":"resolve","status":"ok","elapsed_ms":0.142}]}
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `schema` | string | `"obr-timings"`。 |
| `version` | integer | `1`。 |
| `total_ms` | number | 从会话开始到最终化的总耗时（毫秒，3 位小数）。 |
| `stages` | array | 每项 `{stage, status, elapsed_ms}`；`status` 为 `ok` 或 `failed`。 |

输出位置：

- 人类诊断模式：在诊断之后向 stderr 追加一行 `obr-timings` JSON（仍是结构化 JSON）。
- JSON 诊断模式：`timings` 对象嵌入 `obr-diagnostics` 文档，不额外输出第二份；stderr 保持单行诊断文档。
- 失败/抛错时仍输出已记录阶段与失败阶段。

## 4. 通道与缓冲

`src/support/Support.hpp` / `Support.cpp` 中的 `OutputRouter` 和 `Session` 是唯一输出边界：

- `OutputRouter` 分别缓冲 stdout、stderr、log 三个通道；`flush()` 在命令结束时统一写出。日志目标为 stderr 时，进度/日志缓冲排在诊断缓冲之前；`--log-file` 时日志写入文件、诊断写 stderr。
- `Session` 负责诊断记录、错误分类、阶段 `StageScope`、进度/日志事件、timings 渲染与 JSON/人类格式切换。旧后端与新 ZCP3 后端都通过 `StageScope` 汇报阶段，抛出的 `obr::Error` 由 `Session::reportThrownError` 统一分类并记录。
- 后续链接器/缓存/插件可复用 `OutputRouter`、`SessionConfig`、`DiagnosticRecord`、`LintResult`、`ErrorDoc`/`StageScope` 接口，而不依赖 `obrc` 选项解析器；`--capabilities` 的 `diagnostics.codes` 给出当前完整码表。

## 5. 错误文档查询（`--explain`）

- `obrc --explain CODE`：向 stdout 输出人类可读文档：码、类别、标题、说明、常见原因、修复建议、示例、文档路径。
- `obrc --explain CODE --diagnostic-format=json`：向 stdout 输出 `obr-explain` JSON：

```json
{"schema":"obr-explain","version":1,"code":"SEMA001","category":"sema","title":"类型不匹配","description":"...","cause":"...","example":"...","fix":"...","doc":"Compiler/ObrCompiler/docs/Diagnostics.md#SEMA001"}
```

- 码大小写不敏感并去除首尾空白。未知码：stderr 输出 `CLI006` 诊断（JSON 模式为诊断文档），退出码 2，stdout 为空。
- 目录同时覆盖编译错误码与 lint 规则码（`LINT001` 等指向 Lint.md）。
- 错误分类器在旧后端/前端/模块/语义路径抛出 `obr::Error` 时，基于阶段和消息关键词映射到下列稳定码，因此真实错误都会带一个可查询的 `code`。

## 6. 稳定错误码表

码表分类：CLI 参数、FRONT 前端、MOD 模块、SEMA 语义、IO 文件、BACKEND 后端、LINT 规则、GEN 内部。下表同时在 HTML 锚点提供文档定位；新增码只追加不改变既有码含义。

### 6.1 CLI（参数与查询）

| 码 | 名称/标题 | 说明 | 典型退出码 |
|---|---|---|---|
| <a id="CLI001"></a>`CLI001` | 未知选项 | 命令行出现不认识的 `-`/`--` 选项 | 2 |
| <a id="CLI002"></a>`CLI002` | 选项缺少取值 | 取值选项末尾无值或 `--option=` 为空 | 2 |
| <a id="CLI003"></a>`CLI003` | 选项取值非法 | 取值不在 options/choices 或数值/版本格式非法；旧单横线校验保持退出码 1 | 2（旧校验 1） |
| <a id="CLI004"></a>`CLI004` | 选项组合冲突 | 模式/后端/输出选项互相冲突或查询选项同时给出；旧冲突保留退出码 1 | 2（旧冲突 1） |
| <a id="CLI005"></a>`CLI005` | 缺少输入或必需输出 | 无 `.obr` 输入或编译模式缺 `-o` | 2 |
| <a id="CLI006"></a>`CLI006` | 未知诊断码 | `--explain` 查询不存在的码 | 2 |

### 6.2 前端（FRONT）

| 码 | 名称/标题 | 说明 |
|---|---|---|
| <a id="FRONT001"></a>`FRONT001` | 词法或语法错误 | 非法字符、括号/分号缺失、未结束字符串/注释、非法指令/声明等 parse 错误。 |
| <a id="FRONT002"></a>`FRONT002` | 语言版本不匹配 | 源文件 `#VERSION` 高于 `-version`、同一单元混用 1/2 或非法 `#VERSION`。 |

### 6.3 模块与清单（MOD）

| 码 | 名称/标题 | 说明 |
|---|---|---|
| <a id="MOD001"></a>`MOD001` | 找不到模块头文件 | `import` 的模块在搜索目录中无对应 `.mr`。 |
| <a id="MOD002"></a>`MOD002` | 模块/头文件冲突或重复 | 模块名对应多个头文件、星号/路径映射冲突、模块常量/函数/类型重复等。 |
| <a id="MOD003"></a>`MOD003` | 模块清单 `.manifest` 不合法 | 清单字段错误/重复、`impl` 缺失或路径非法。 |
| <a id="MOD004"></a>`MOD004` | 模块依赖或动态库元数据错误 | `depends`/`requires`、ABI、依赖成环、`.zdll`/`.obrmeta` 侧车校验失败。 |
| <a id="MOD005"></a>`MOD005` | 模块版本或版本约束非法 | 版本号/约束语法非法或版本冲突无法选出候选。 |

### 6.4 语义（SEMA）

| 码 | 名称/标题 | 说明 |
|---|---|---|
| <a id="SEMA001"></a>`SEMA001` | 类型不匹配 | 赋值/返回/运算/初始化类型不兼容，隐式转换被拒绝。 |
| <a id="SEMA002"></a>`SEMA002` | 名称未解析 | 未声明、不可见或拼写错误的变量/常量/函数/类型。 |
| <a id="SEMA003"></a>`SEMA003` | 声明重复 | 变量/函数签名/类型/常量重复。 |
| <a id="SEMA004"></a>`SEMA004` | 控制流错误 | 缺失返回值、void 返回值、break/continue/fallthrough/goto/标号位置错误。 |
| <a id="SEMA005"></a>`SEMA005` | 常量求值错误 | 除零、越界、非常量表达式、常量类型不匹配等。 |
| <a id="SEMA006"></a>`SEMA006` | main 入口错误 | main 缺失/重复/参数或返回类型不合法。 |
| <a id="SEMA007"></a>`SEMA007` | 所有权、析构或 defer 错误 | `@Destruct`/union/析构链、defer 记录与 goto 约束错误。 |
| <a id="SEMA008"></a>`SEMA008` | 调用、实参或重载错误 | 调用签名/实参数量或类型/out-ref 左值/重载歧义/方法签名错误。 |
| <a id="SEMA009"></a>`SEMA009` | 泛型或模板错误 | 类型实参数量、约束、递归/单态化失败。 |
| <a id="SEMA010"></a>`SEMA010` | namespace/using 作用域错误 | using/namespace 声明位置、限定名或可见性错误。 |
| <a id="SEMA011"></a>`SEMA011` | 访问私有成员或类型 | private 类型/常量/函数/成员跨模块/类访问未授权。 |
| <a id="SEMA012"></a>`SEMA012` | 接口、继承或重写错误 | 接口实现/继承环/@Overwrite/方法表/虚派发声明错误。 |
| <a id="SEMA013"></a>`SEMA013` | atomic/volatile 约束错误 | 原子内建类型/内存序/volatile 指针转换/对齐错误。 |
| <a id="SEMA014"></a>`SEMA014` | 集合、数组或 span 错误 | array/list/set/map/span 的元素/键类型、下标、容量/借用约束错误。 |
| <a id="SEMA015"></a>`SEMA015` | 闭包、函数指针或失败传播错误 | lambda/closure/fn 签名、捕获、绑定方法、@Fails/?/try/catch/throw 错误。 |
| <a id="SEMA016"></a>`SEMA016` | 值类型错误 | tuple/Option/Result/complex/fixed/vector/float32/long double 构造或操作错误。 |
| <a id="SEMA017"></a>`SEMA017` | 语言特性与后端/版本不兼容 | 在 `--legacy` 或 `#VERSION 1` 使用仅 ZCP3/`#VERSION 2` 支持的特性。 |
| <a id="SEMA099"></a>`SEMA099` | 其他语义错误 | 已分类语义错误之外的保留名/布局/组合约束失败。 |

### 6.5 IO 与后端

| 码 | 名称/标题 | 说明 |
|---|---|---|
| <a id="IO001"></a>`IO001` | 输入文件读取失败 | 源/头/输入对象不存在、无权限或读取失败。 |
| <a id="IO002"></a>`IO002` | 输出文件写入失败 | 输出映像/侧车/日志文件无法写入。 |
| <a id="IO003"></a>`IO003` | 输入文件类型不受支持 | 如非 `.obr` 源文件被当作输入。 |
| <a id="BACKEND001"></a>`BACKEND001` | ZCP3/ZBIN 后端错误 | ZCP3 降级/编码/校验拒绝程序或内部约束失败（如非法 `__zap__`、共享库无导出、堆大小非法）。 |
| <a id="BACKEND002"></a>`BACKEND002` | 旧后端代码生成或对象写入错误 | 旧 ZPB1/ZNB1/ZLO1 后端生成/对象/布局约束失败。 |

### 6.6 Lint 与内部

| 码 | 名称/标题 | 说明 |
|---|---|---|
| <a id="LINT000"></a>`LINT000` | Lint 内部错误 | lint 分析器内部异常/未预期 AST（正常输入不应出现）。 |
| <a id="LINT001"></a>`LINT001` | 未使用局部变量 | 详见 [Lint.md](Lint.md#LINT001)。 |
| <a id="LINT002"></a>`LINT002` | 不可达代码 | 详见 [Lint.md](Lint.md#LINT002)。 |
| <a id="LINT003"></a>`LINT003` | 未使用局部常量 | 详见 [Lint.md](Lint.md#LINT003)。 |
| <a id="LINT004"></a>`LINT004` | 变量自赋值 | 详见 [Lint.md](Lint.md#LINT004)。 |
| <a id="GEN001"></a>`GEN001` | 编译器内部错误 | 自检失败或未归类内部异常。 |

## 7. 示例：真实错误的 JSON 诊断与查询

```powershell
obrc bad.obr --diagnostic-format=json -o bad.zbin
# stderr: 单行 {"schema":"obr-diagnostics",...,"diagnostics":[{"code":"SEMA001",...}]}
# 退出码 1

obrc --explain SEMA001
# stdout: SEMA001 文档（说明/原因/示例/修复建议）
obrc --explain SEMA001 --diagnostic-format=json
# stdout: {"schema":"obr-explain","version":1,"code":"SEMA001",...}
```

## 8. 版本与稳定性

- `obr-diagnostics` / `obr-diagnostic` / `obr-progress` / `obr-log` / `obr-timings` 的 `version` 当前均为 1。
- 已发布字段只增不改、不删除；新字段为向后兼容扩展。错误码字符串稳定，不复用于其他语义。
- 兼容优先：旧 `obrc` 默认人类输出的错误文本/退出码/`zdll` stdout 行保持不变；JSON 模式是新增能力。
