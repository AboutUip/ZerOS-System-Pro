# ZerOS Static Archive（ZLA1）

> 规范状态：**预留（Reserved），P5 才实现**  
> 登记项：`zla1-archive`  
> 格式全名：ZerOS Static Archive  
> magic：`ZLA1`  
> 版本字段：`formatVersion`

## 1. 定位

`.zla` 是多个 `.zlo` 的静态归档，类似 `.a`：

```text
.zlo + .zlo + ... -> .zla
.zla + .zlo       -> obrld
```

当前阶段不产生、不读取，也不进入 `file` 的正式分类；只保留 magic 和扩展名，避免以后与 `.zlo` 冲突。

## 2. 最小契约

- magic 精确 ASCII `ZLA1`；
- `formatVersion` 为 `1`；
- 归档成员是 `.zlo`，不是最终映像；
- 成员顺序和重名规则在 P5 冻结；
- 不设固定成员数量上限。

## 3. `file` 输出

```text
ZerOS static archive (ZLA1), version 1
```

## 4. 状态

P5 之前：

- `file` 可以把 `ZLA1` 识别为保留格式，但不得宣称归档可链接；
- `obrld` 不接受 `.zla`；
- 任何构建脚本不得依赖 `.zla`。
