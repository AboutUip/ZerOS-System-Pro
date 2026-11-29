# ZerOS Linkable Object（ZLO1）

> 规范状态：**规范性（P1 冻结，尚未实现）**  
> 登记项：`zlo1-object`  
> 格式全名：ZerOS Linkable Object  
> magic：`ZLO1`  
> 版本字段：`formatVersion`  
> 计划（本地，不交付）：`ZloBuild`
>
> 参考实现：尚未产生

## 1. 定位

`.zlo` 是可链接目标文件，不是可执行映像：

```text
.obr 源文件
  -> .zlo 可链接目标（本规范）
  -> obrld
  -> 最终 ZPB1 / ZNB1 / .zdll / .zo
```

`.zlo` 不包含核心号、`-slot` 位移、任务窗口起点、最终栈/堆地址、构建顺序或宿主绝对路径。这些都由链接阶段决定。

## 2. 头部

P1 冻结以下字段；具体字节偏移在 P1 实现前固定：

| 字段 | 宽度 | 说明 |
|---|---:|---|
| `magic` | 4 | ASCII `ZLO1` |
| `formatVersion` | u32 | 对象格式版本，当前 `1` |
| `headerSize` | u32 | 头部总长度 |
| `flags` | u64 | 必需能力位；未知必需位拒绝 |
| `sectionCount` | u64 | section 数 |
| `symbolCount` | u64 | 符号数 |
| `relocCount` | u64 | 重定位数 |
| `stringBytes` | u64 | 字符串表长度 |
| `languageVersion` | u32 | 源语言 `#VERSION` |
| `abiVersion` | u32 | 对象 ABI |
| `compilerBuildId` | 固定/变长 | 编译器 build ID |
| `sourcePath` | 变长 | 相对路径，禁止宿主绝对路径 |
| `sourceHash` | 32 | 源内容 SHA-256 |

所有计数使用 64 位；字符串 UTF-8；小端；不写时间戳。

## 3. Section

section 表项至少包含：

```text
type u32
flags u32
offset u64
size u64
align u64
link u32
info u32
reserved u64
```

保留类型：

```text
CODE / DATA / BSS / RODATA / SYMBOLS / RELOCS / DEBUG / EXTRA
```

- 不设固定 section 数量上限；
- 未知可选 section 可忽略；
- 未知必需 flag/类型必须拒绝；
- 输出时按稳定顺序写回，保证确定性。

## 4. 符号

```text
nameOffset u32
binding    local | global | undefined
visibility default | hidden
section    u32
value      u64
size       u64
```

- `local` 只在对象内可见；
- `global` 可被其他对象解析；
- `undefined` 由链接器解析；
- 重复强符号报错；
- 不设固定符号数上限；
- 符号名是编译器最终名，不在对象里重新做语言级修饰。

## 5. 重定位

```text
type u32
width u8/u16/u32/u64
offset u64
symbolIndex u32
addend i64
```

P1 至少支持：

```text
ABS_ADDR
REL_ADDR
CALL_TARGET
DATA_REF
```

未知必需重定位类型报错，不静默猜测。

## 6. 链接

```bash
obrld a.zlo b.zlo -slot 2 -o kernel/start
obrld app.zlo -pie -slot 0 -o bin/app
obrld drv.zlo -flat -o drivers/drv.zo
```

规则：

- 接受任意数量 `.zlo`；
- `-slot` / `-flat` / `-shared` / `-pie` 只在链接阶段；
- 未解析符号/重复强符号/ABI 不匹配必须拒绝；
- 输出遵循 ZPB1/ZNB1/.zdll/.zo 的既有契约；
- `.zla` 是 P5 的静态归档，不属于本阶段。

## 7. `file` 输出

```text
ZerOS linkable object (ZLO1), version 1
```

`file` 只检查 magic 和 `formatVersion`，不把 `.zlo` 当成可执行程序。

## 8. 兼容性与上限

- 不设固定 symbol/section/relocation 数量上限；
- 破坏布局的变化必须提升 `formatVersion`；
- 未知可选 section 可忽略；未知必需版本/flag 拒绝；
- 对象不绑定核心/窗口；
- 缓存键必须包含本对象的格式版本和编译器 build ID（见本地规划 `ZloBuild`，不交付）。
