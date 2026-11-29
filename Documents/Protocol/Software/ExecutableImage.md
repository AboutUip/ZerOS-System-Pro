# ZerOS ZAP Program Binary（ZPB1）/ ZerOS Native Binary（ZNB1）

> 规范状态：**规范性（Normative）**  
> 格式全名：ZerOS ZAP Program Binary / ZerOS Native Binary  
> magic：`ZPB1` / `ZNB1`  
> 版本字段：`formatVersion`  
> 登记项：`zpb1-executable`、`zpb1-shared`、`zpb1-flat`、`znb1-native`  
> 参考实现（非规范）：`Compiler/ObrCompiler/src/image/Write.cpp`、`NativeImage.cpp`

## 1. 通用规则

- 多字节整数为小端。
- 所有偏移从文件开头按八位组计。
- `magic` 是不透明的 4 字节格式族标签；`ZPB1` / `ZNB1` 的末尾数字是历史 magic 的一部分，不是版本。版本只看头部 `formatVersion`。
- 文件至少包含完整头部；截断文件必须被拒绝，不能按“可能是”分类。
- 扩展名不是格式判定的依据；`.zdll` / `.zo` 只是登记提示。
- 消费者必须拒绝不支持的必需版本。
- 未列出的头部字段不得被第三方解释为稳定 ABI。

## 2. ZPB1

### 2.1 头部

| 偏移 | 宽度 | 字段 | 说明 |
|---:|---:|---|---|
| 0 | 4 | `magic` | 精确 ASCII `ZPB1`（`5A 50 42 31`） |
| 4 | 2 | `formatVersion` | `1` = 未链接；`3` = 带链接目录 |
| 6 | 2 | `headerRevision` | 当前为 `1`；消费者不得据此猜布局 |
| 8 | 4 | `instructionCount` | 展开后的指令条数 |
| 12 | 4 | `payloadSize` | 仅版本 3；指令区八位组数 |
| 16 | `payloadSize` | `payload` | 编码后的 ZAP 指令 |
| 16 + payloadSize | 2 | `linkKind` | 仅版本 3：`1` executable，`2` shared |
| +2 | 2 | `reserved` | 必须为 0 |
| +4 | 4 | `exportCount` | 导出符号数 |
| +8 | 4 | `importCount` | 导入符号数 |
| +12 | 4 | `relocCount` | 重定位数 |
| 之后 | 变长 | 链接目录项 | 见 2.3 |

版本 1 没有 `payloadSize` 与链接目录，`payload` 从偏移 12 开始。版本 2 未定义，消费者必须拒绝。

### 2.2 合法性

- `instructionCount` 与 payload 解码结果必须一致；
- `payloadSize` 不得超过文件剩余长度；
- 链接目录的计数必须能在文件内完整读完；
- `linkKind` 只能是 1 或 2；
- 导出/导入/重定位项必须按顺序完整，不能越界；
- 任何计数导致算术溢出时拒绝。

### 2.3 链接目录

导出项：

```text
nameLength u8   1..64
name         nameLength 个 ASCII 可打印八位组（0x21..0x7E）
index        u32 指令下标
```

导入项：

```text
nameLength u8 / name / moduleLength u8 / module / index u32
```

重定位项：

```text
index  u32
field  u8
pad    u8（0）
addend i64
```

名字是 1 字节长度前缀，最长 64；当前实现只接受 ASCII 可打印字符。第三方不得把名字长度解释为 32 位。

### 2.4 `file` 映射

| 条件 | 输出 |
|---|---|
| `formatVersion=1` | `ZerOS ZAP program image (ZPB1), version 1, executable` |
| `formatVersion=3`，`linkKind=1` | `ZerOS ZAP program image (ZPB1), version 3, executable` |
| `formatVersion=3`，`linkKind=2` | `ZerOS ZAP dynamic library (ZPB1), version 3, shared` |
| `formatVersion=3`，`linkKind=1` 且扩展名 `.zo` | `ZerOS task-window driver (ZPB1), version 3, flat`（临时扩展名辅助） |

`linkKind` 在 payload 之后，`file` 必须先读出 `payloadSize` 才能定位，不能只看前 12 字节。

## 3. ZNB1

### 3.1 头部

| 偏移 | 宽度 | 字段 | 说明 |
|---:|---:|---|---|
| 0 | 4 | `magic` | 精确 ASCII `ZNB1`（`5A 4E 42 31`） |
| 4 | 2 | `formatVersion` | 当前 `1` |
| 6 | 2 | `headerRevision` | 当前 `0` |
| 8 | 4 | `codeSize` | 原生代码八位组数 |
| 12 | `codeSize` | `code` | 入口先设置硬件栈，再执行 |
| 之后 | 可选 | 导出表 | `u32 count` + 条目；尾部可有两个 u32 保留 |

ZNB1 是可执行原生映像；它不是 `.zlo`，也不带链接目录。没有导出表时，文件可以在 `code` 后结束。

### 3.2 合法性

- `codeSize` 不得越出文件；
- 入口代码必须满足 CPU 的原生取指约定；
- 导出表只在文件还有剩余字节时解析，计数必须完整；
- 扩展名不决定是否为 native；magic 优先。

### 3.3 `file` 映射

```text
ZerOS native program image (ZNB1)
```

## 4. 兼容与禁止

- 不得把 `ZPB1` 版本 3 的链接目录省略后仍标成版本 3；
- 不得把 `.zdll` 仅凭扩展名判成动态库，必须检查 `linkKind=2`；
- 不得把 `.zo` 仅凭扩展名判成 flat，除非规范明确该版本没有 flat 字段；当前版本 3 正是这种情况，登记表标记为 `current-extension-only`；
- 后续若给 ZPB1 增加 flat flag，必须提升格式版本或明确可选字段规则，并更新本文件和 `formats.json`。

## 5. 验证 fixture

`formats.json` 中的 `fixtureHex` 提供最小头部：

- `zpb1-executable`：版本 3、`linkKind=1`；
- `zpb1-shared`：版本 3、`linkKind=2`；
- `zpb1-flat`：版本 3、`linkKind=1`，用 `.zo` 扩展名；
- `znb1-native`：版本 1、空代码。

`Toolchain/protocol-check.mjs` 必须能按这些 fixture 得到 `fixtureLabel`，并拒绝截断/未知版本/越界计数。

## 6. ZZAP（`zeros.zap/1`）

`zeros.zap/1` 是 P2a 的 ZAP 解释映像：64 B 头 + UTF-8 ZAP 文本负载。旧 ZPB1 不得伪装成该格式；消费者必须拒绝未知版本、错误头长、负载长度不符和 SHA-256 不符。

| 偏移 | 宽度 | 字段 | 说明 |
|---:|---:|---|---|
| 0 | 4 | `magic` | 精确 ASCII `ZZAP` |
| 4 | 2 | `formatVersion` | 必须为 `1` |
| 6 | 2 | `headerBytes` | 必须为 `64` |
| 8 | 4 | `flags` | bit0 executable；其余保留 0 |
| 12 | 4 | `payloadBytes` | 文本负载八位组数 |
| 16 | 4 | `entryLine` | 入口行号（0 起）；0 为第一行 |
| 20 | 12 | `reserved` | 必须 0 |
| 32 | 16 | `abiHash` | `zeros.syscall/2` schema hash 前 16 B；0 表示未绑定 |
| 48 | 16 | `payloadSha256` | 负载 SHA-256 前 16 B |
| 64 | `payloadBytes` | `payload` | UTF-8 ZAP 文本，一行一条指令；空行忽略 |

`Toolchain/zap-image.mjs` 是参考编码/解码器；`Toolchain/build-zap-image.mjs` 负责把 `.zap` 文本包成映像。装载器必须先校验头、长度和 SHA-256，再交给 ZAP 解析器；不得按扩展名猜。
