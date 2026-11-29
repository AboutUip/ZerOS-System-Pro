# 软件格式登记表

> 规范状态：**规范性（Normative）**  
> 机器可读源：`formats.json`  
> 本文件是它的可读快照；冲突时以 `formats.json` 为准。

`magic` 是不透明的格式族标签。末尾数字不是版本；版本只由头部 `formatVersion` 字段表示一次。正文、索引和 `file` 标签禁止写 `ZPB1 v3`。

## 1. 登记项

| ID | 全名 | magic | formatVersion | 类型 | 扩展名 | 状态 | `file` 标签 |
|---|---|---|---|---|---|---|---|
| `zpb1-executable` | ZerOS ZAP Program Binary | `ZPB1` | 1, 3 | executable | 无 | current | `ZerOS ZAP program image (ZPB1), version {version}, executable` |
| `zpb1-shared` | ZerOS ZAP Program Binary | `ZPB1` | 3 | shared | `.zdll` | current | `ZerOS ZAP dynamic library (ZPB1), version {version}, shared` |
| `zpb1-flat` | ZerOS ZAP Program Binary | `ZPB1` | 3 | flat | `.zo` | current-extension-only | `ZerOS task-window driver (ZPB1), version {version}, flat` |
| `znb1-native` | ZerOS Native Binary | `ZNB1` | 1 | native | 无 | current | `ZerOS native program image (ZNB1)` |
| `zlo1-object` | ZerOS Linkable Object | `ZLO1` | 1 | object | `.zlo` | planned | `ZerOS linkable object (ZLO1), version 1` |
| `zla1-archive` | ZerOS Static Archive | `ZLA1` | 1 | archive | `.zla` | reserved | `ZerOS static archive (ZLA1), version 1` |
| `zap1-executable` | ZerOS ZAP Interpreted Image | `ZZAP` | 1 | executable | `.zap` | current | `ZerOS ZAP interpreted image (ZZAP), version 1, executable` |

## 2. 状态

| 状态 | 含义 |
|---|---|
| `current` | 编译器/装载器当前产生或读取；`file` 应识别 |
| `current-extension-only` | 格式本体存在，但当前头缺少独立判别字段；暂以扩展名辅助 |
| `planned` | 已冻结格式，实现尚未产生；不得宣称已兼容 |
| `reserved` | 只保留 magic/扩展名，当前不产生、不读取 |

## 3. ID 规则

- ID 小写、`-` 分隔、全局唯一；
- `magic + kind` 是格式身份，不能只用 magic 区分 executable/shared/flat；
- `fullName` 必须与 magic 对应，同一 magic 的 fullName 必须一致；
- `fileLabel` 必须包含 magic；
- `mime` 使用 `application/x-zeros-*`；
- `spec` 必须指向本目录的一份规范正文；
- `fixtureHex` 必须是可校验的最小合法头部，`fixtureLabel` 必须与分类结果一致。

## 4. 兼容性

- 新版本只增加可选 section/字段时，旧消费者可以忽略；
- 新版本改变固定字段位置、宽度或语义时，必须提升 `formatVersion`；
- 消费者遇到未知必需版本必须报 `unsupported version`，不能按旧布局猜；
- 任何新增/修改条目必须同轮更新 `formats.json`、正文、fixture 和 `file` 测试。

## 5. 生成与校验

计划中的生成器会从 `formats.json` 产出：

- `file` 的匹配表；
- `ObrExtension` 的扩展名/预览关联；
- 文档表格；
- fixture 期望输出。

在生成器落地前，`Toolchain/protocol-check.mjs` 负责校验登记表、正文存在性、标签唯一性、`fullName` 一致性和 fixture 分类。
