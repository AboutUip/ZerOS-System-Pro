# 文件识别：`file` 命令契约

> 规范状态：**规范性（Normative，目标行为）**  
> 参考实现：`ZerOS-PRO/Resource/Bin/file.obr`  
> 登记表：`formats.json`

## 1. 范围

`file` 回答“这个路径是什么”，不负责判断它是否可执行、是否可信或是否属于某个用户。

```text
file [选项] [路径...]
```

没有路径时读标准输入，名字写 `(standard input)`。

## 2. 分类优先级

必须按以下顺序，第一个命中即停止：

1. 目录；
2. 普通文件大小为 0 → `empty`；
3. 读取开头最多 256 KiB；
4. 固定偏移的软件格式 magic；
5. 全部八位组为 9、10、13、32..126 → `ASCII text`；
6. 合法 UTF-8 且含非 ASCII → `UTF-8 text`；
7. 其他 → `data`。

magic 必须先于文本判断；二进制程序不得因为可打印字节比例高而被报成文本。magic 是不透明标签，版本从头部 `formatVersion` 读取，不按 magic 末尾数字推断。

## 3. 固定标签

| 条件 | 标准输出（不含路径） |
|---|---|
| 目录 | `directory` |
| 空普通文件 | `empty` |
| ASCII | `ASCII text` |
| UTF-8 | `UTF-8 text` |
| ZPB1，`formatVersion=1` | `ZerOS ZAP program image (ZPB1), version 1, executable` |
| ZPB1，`formatVersion=3`，`linkKind=1` | `ZerOS ZAP program image (ZPB1), version 3, executable` |
| ZPB1，`formatVersion=3`，`linkKind=2` | `ZerOS ZAP dynamic library (ZPB1), version 3, shared` |
| ZPB1，`formatVersion=3`，`linkKind=1` + `.zo` | `ZerOS task-window driver (ZPB1), version 3, flat` |
| ZNB1，`formatVersion=1` | `ZerOS native program image (ZNB1)` |
| ZLO1，`formatVersion=1` | `ZerOS linkable object (ZLO1), version 1` |
| ZLA1，`formatVersion=1` | `ZerOS static archive (ZLA1), version 1` |
| ZZAP，`formatVersion=1` | `ZerOS ZAP interpreted image (ZZAP), version 1, executable` |
| 未知/损坏 | `data` |

标签大小写、括号和空格必须逐字一致；不得输出“可能是”“大概”或本地化替代词。`ZPB1` / `ZNB1` / `ZLO1` / `ZLA1` / `ZZAP` 是 magic，不是版本；上表的版本只来自 `formatVersion` 字段。ZZAP 的 MIME 是 `application/x-zeros-zzap-executable`。

## 4. 输出语法

默认：

```text
<path>: <type>\n
```

- 路径按调用方给出的形式输出，不做绝对路径规范化；
- `(standard input): <type>`；
- 每个输入一行；
- 诊断只写描述符 2。

选项：

| 选项 | 行为 |
|---|---|
| `-b` | 不输出路径和冒号，只输出 type |
| `-d` | 不读正文，只按 stat：目录/空/data |
| `-h` | 当前没有符号链接；接受并与默认相同 |
| `-i` | 输出登记表 `mime`；文本用 `text/plain; charset=us-ascii` / `utf-8` |
| `-m` / `-M` | 本系统没有 magic 文件；给待测文件时写 `file: magic file not used` 到 stderr，按内置规则输出，最终退出 1 |

## 5. 错误与退出码

```text
file: <path>: No such file or directory
file: read error
file: invalid option
file: magic file not used
```

- 成功分类全部输入：`0`；
- 任一打开/读取/选项错误：`1`；
- 没有输入时读 stdin；
- 错误后继续处理后续路径，最终仍为 `1`；
- 不得把诊断写进 stdout。

## 6. `-i` MIME

登记表 `mime` 是唯一来源：

```text
application/x-zeros-zpb1-executable
application/x-zeros-zpb1-shared
application/x-zeros-zpb1-flat
application/x-zeros-znb1
application/x-zeros-zlo1
application/x-zeros-zla1
```

文本：

```text
text/plain; charset=us-ascii
text/plain; charset=utf-8
```

## 7. 当前实现差距

当前 `file.obr`：

- 只做目录/空/ASCII/UTF-8/data；
- 不读 `ZPB1`/`ZNB1`/`ZLO1`/`ZLA1` magic；
- `-m`/`-M` 直接报 `magic file not used`；
- 没有内置格式表。

因此当前实现**不符合本规范的第 2/3 节**。补齐顺序：

1. 内置 magic 表；
2. ZPB1/ZNB1 分类；
3. ZLO1/ZLA1 分类（P1/P5）；
4. `-i` MIME；
5. fixture 与 `file` 输出测试。
