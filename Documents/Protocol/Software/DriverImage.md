# ZerOS ZAP Program Binary（ZPB1）· flat 任务窗口驱动

> 规范状态：**规范性（Normative）**  
> 登记项：`zpb1-flat`  
> 格式全名：ZerOS ZAP Program Binary  
> magic：`ZPB1`，`formatVersion=3`，`linkKind=1`，`.zo`  
> 参考实现（非规范）：`ZerOS-PRO/Kernel/Exec/flat.obr`、`Driver/**`

## 1. 识别

任务窗口驱动必须满足：

```text
magic            ZPB1
formatVersion    3
linkKind         1
扩展名           .zo（当前辅助判别）
```

当前 `ZPB1`，`formatVersion=3` 的头部**没有 flat 标志**，因此 `.zo` 与普通 executable 的头部可以相同。`file` 在当前版本只能结合 `.zo` 后缀判定，登记表状态为 `current-extension-only`。

后续版本必须增加可判别的 flat flag，或引入新的格式版本；不能长期依赖扩展名。

## 2. 布局与装入

- 代码/静态区/栈/堆位于 512 KiB 任务窗口；
- 由 `spawnFlat` 分配窗口；
- 装入前设置 `bound`；
- 不绑定核心槽，窗口位置由分配器决定；
- 使用 `ZPB1`，`formatVersion=3` 的链接目录（导出/导入/重定位）；
- 不得当作普通 `/bin` 程序直接执行。

## 3. `file` 输出

当前版本：

```text
ZerOS task-window driver (ZPB1), version 3, flat
```

只有在路径后缀为 `.zo` 且头部满足 `linkKind=1` 时才允许这个标签。头部不满足时必须退回 `ZerOS ZAP program image ... executable` 或 `data`，不能因为后缀就宣称 flat。

## 4. 兼容性

- flat 布局变化必须同步 `LinkableObject` / `ExecutableImage` 的版本规则；
- `.zo` 仍是 ZPB1 家族，不是新 magic；
- 如果增加 flat flag，必须更新 `formats.json`、`ExecutableImage.md`、`file` 测试和扩展关联。

## 5. fixture

`formats.json` 的 `zpb1-flat` fixture 与 executable 头部相同，仅扩展名不同。`protocol-check` 必须验证“头部 + `.zo` 后缀”才得到 flat 标签。
