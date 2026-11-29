# ZerOS ZAP Program Binary（ZPB1）· shared 动态库

> 规范状态：**规范性（Normative）**  
> 登记项：`zpb1-shared`  
> 格式全名：ZerOS ZAP Program Binary  
> magic：`ZPB1`，`formatVersion=3`，`linkKind=2`  
> 参考实现（非规范）：`Compiler/ObrCompiler/src/image/Write.cpp`、`ZerOS-PRO/System/Loader/loader.obr`

## 1. 识别

动态库必须同时满足：

```text
magic            ZPB1
formatVersion    3
linkKind         2
扩展名           .zdll（提示，不是判定依据）
```

只检查 `.zdll` 后缀、不检查 `linkKind` 的实现不符合本规范。

## 2. 布局

使用 [ExecutableImage.md](./ExecutableImage.md) 的 `ZPB1`，`formatVersion=3` 头：

```text
header (16 bytes)
payload
link directory:
  linkKind=2
  reserved
  exports
  imports
  relocations
```

动态库：

- 必须至少导出一个符号；
- 不得有 `main` 入口；
- 可以没有 `-pie`；不能同时使用 `-shared` 和 `-pie`；
- 导入项记录模块名和符号名，由装载器在进入 `main` 前解析；
- 动态库的代码/数据重定位由链接目录描述；
- 动态库不使用任务窗口 `flat` 布局；`.zo` 是另一类。

## 3. 载入

- 客程序路径 `/lib/<模块名>.zdll`；
- 同一模块在一份任务/核心中只装一次；
- 装载器按导入模块名解析；
- 未解析导入、版本不支持、链接目录越界必须拒绝加载；
- 动态库的导出名与编译器生成的符号名逐字匹配。

## 4. `file` 输出

```text
ZerOS ZAP dynamic library (ZPB1), version 3, shared
```

路径前缀由调用方按 `file` 语法添加。

## 5. 兼容性

- `.zdll` 的 magic 仍是 `ZPB1`，不能只看后缀；
- 破坏导入/导出/重定位布局必须提升格式版本；
- 当前没有独立的 `.zdll` magic；如果未来引入，必须新增登记项，不修改 `ZPB1` 的既有含义。

## 6. fixture

`formats.json` 的 `zpb1-shared` fixture 是最小版本 3 头，`linkKind=2`、空 payload、空链接表。`protocol-check` 必须用 `linkKind` 得到 `shared` 标签。
