# ZerOS 软件格式与命令协议

> 规范状态：**规范性（Normative）**  
> 全名：ZerOS Software Format and Command Interface  
> 登记表：`formats.json`（机器可读，优先级最高）  
> 正文：本目录各格式文档  
> 参考实现（非规范）：`Compiler/ObrCompiler/`、`ZerOS-PRO/Resource/Bin/file.obr`

本目录定义“程序/文件/命令”这一层的对外契约，不描述 CPU、内存、显卡等硬件协议；硬件协议见 [PhysicalHardware](../PhysicalHardware/README.md)。

软件协议族不使用 `ZXXn` 协议标识。格式身份由 `magic + kind` 决定，版本由头部 `formatVersion` 字段决定；magic 末尾的数字不是版本。

## 1. 格式全名

| magic | 全名 | 类型 | 版本来源 |
|---|---|---|---|
| `ZPB1` | ZerOS ZAP Program Binary | executable / shared / flat | 头部 `formatVersion` |
| `ZNB1` | ZerOS Native Binary | native executable | 头部 `formatVersion` |
| `ZLO1` | ZerOS Linkable Object | linkable object | 头部 `formatVersion` |
| `ZLA1` | ZerOS Static Archive | static archive | 头部 `formatVersion` |

## 2. 文档

| 文档 | 管什么 |
|---|---|
| [FormatRegistry.md](./FormatRegistry.md) | 登记表说明、ID 规则、兼容性 |
| [ExecutableImage.md](./ExecutableImage.md) | `ZPB1` / `ZNB1` 程序映像 |
| [DynamicLibrary.md](./DynamicLibrary.md) | `.zdll` / `ZPB1` shared |
| [DriverImage.md](./DriverImage.md) | `.zo` / `ZPB1` flat |
| [LinkableObject.md](./LinkableObject.md) | `ZLO1` / `.zlo`（P1 实现） |
| [Archive.md](./Archive.md) | `ZLA1` / `.zla`（P5 预留） |
| [FileIdentification.md](./FileIdentification.md) | `file` 的输出、优先级和错误 |
| [CommandInterface.md](./CommandInterface.md) | argv、stdin/stdout/stderr、退出码、诊断 |

## 3. 权威优先级

```text
formats.json（机器登记表）
  > 本目录的格式正文
  > 格式正文里的摘要
  > 参考实现
```

参考实现与本文冲突时，以本文和 `formats.json` 为准。

## 4. 版本策略

- `magic` 是不透明的格式族标签，例如 `ZPB1`；末尾数字是历史 magic 的一部分，不是版本，不得从中推断 `formatVersion`（`ZPB1` 的当前版本可以是 1 或 3）；
- `formatVersion` 是头部字段，标识格式版本，不混同语言 `#VERSION` 或 ABI；
- 正文、索引和 `file` 标签不得写 `ZPB1 v3` 这类把 magic 和版本重叠的写法；应写 `ZPB1`，`formatVersion=3`；
- 破坏性布局变化必须提升 `formatVersion` 或引入新 magic；
- 只追加的可选 section/字段可以保持版本，消费者必须忽略未知可选内容；
- 未知必需版本必须拒绝，不能猜；
- 扩展名只是提示，不是格式判定的唯一依据。

## 5. `file` 的当前状态

当前 `ZerOS-PRO/Resource/Bin/file.obr` 仍是**旧行为**：只区分目录、空、ASCII、UTF-8、data，**还没有读取 ZPB1/ZNB1/ZLO1 魔数**。

本目录定义的是目标契约。实现必须按 [FileIdentification.md](./FileIdentification.md) 补齐 magic 分类后，才能宣称兼容本规范。

## 6. 新格式的准入

新增格式必须同时提交：

1. `formats.json` 条目，包含 `fullName`；
2. 一份规范正文；
3. 合法/非法 fixture 和 `file` 期望输出；
4. 生产者和消费者；
5. 版本/兼容说明。

没有登记表的格式不得进入 `file` 或扩展的正式分类。
