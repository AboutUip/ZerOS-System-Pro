# ZBIN/ZCP3 构建缓存与支持层

本文说明新 ZCP3/ZBIN 后端的统一内容寻址构建缓存、CLI 行为、目录布局、
失效/自愈/裁剪规则和验证方法。旧 ZPB1/ZNB1/ZLO1/ZLA1 后端仍使用
`Toolchain/Build/Cache.mjs` + `LinkCache.mjs`（`.cache/obr`，`.zlo`/`.zla`
键与格式）不变。

## 1. 分层

| 文件 | 职责 |
| --- | --- |
| `Toolchain/Build/ZbinCache.mjs` | 存储与 schema `zeros.zbin.cache/1`：规范化 key 输入、稳定 JSON、manifest、content-hashed blob、读取校验自愈、按条目裁剪。 |
| `Toolchain/Build/ZbinSupport.mjs` | 构建支持层：缓存目录/上限策略、Obr 编译/对象/归档/链接 key 构造器、头文件/清单/impl 摘要收集、`ZbinBuildCache` 会话、artifact 校验/物化、缓存检查与清理。 |
| `Toolchain/zbin-cache.mjs` | 本地缓存维护 CLI：`path` / `stats` / `list` / `verify` / `prune` / `clear`。 |
| `Toolchain/zbin-build.mjs` | ZBIN project 构建（`zbin-tool`）继续使用同一 `ZbinCache` 存储；新增 `--cache-max-bytes`/环境变量策略与裁剪。 |
| `ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs` | `--zbin --incremental` 走 `ZbinSupport` 整目标内容寻址缓存；legacy 分支保持原 `Cache.mjs`/`LinkCache.mjs` 路径。 |
| `ZerOS-PRO/Hardware/Nas/Server/build-kernel.mjs` | 默认 ZBIN 路径新增整目标内容寻址增量缓存；`--legacy` 路径不变。 |

`zeros.zbin.cache/1` 的规范身份固定为：

```json
{
  "container": "ZBIN",
  "formatVersion": 1,
  "abi": "ZCP3-1",
  "isa": "ZCP3-1",
  "endian": "little",
  "instructionBytes": 16,
  "registerCount": 64
}
```

## 2. 缓存 key 维度

key = `sha256(stableStringify(normalizeZbinCacheInput(input)))`。规范化输入固定包含：

- `schema`: `zeros.zbin.cache/1`
- `action`: `zbin:build` / `zbin:object` / `zbin:archive` / `zbin:link`
- `target`: 目标 id
- `format`: 上节格式/ABI/ISA/endian/指令宽度/寄存器数
- `compiler`: `{tool, identity(工具文件 sha256), tag}`
- `flags`: 规范化后的全部编译/链接选项（保持顺序；`-I` 路径统一提升进 `options.includes`）
- `options`: 语言版本（默认 2）、目标类型 `kind`（`executable`/`shared`/`driver`/`object`/`archive`）、
  排序后的 include 路径、`debug`/`shared`/`driver`/`pie`/`flat`/`slot`/`heapBytes`/
  `bitAddressMemory` 摘要、`outputName`（仅 basename）、缺失头列表；driver 目标还包含
  规范化后的 `driverMeta`（module/version/abi/matches/provides，修改元数据会使 key 失效）；
  链接 key 还带 `compiler` 与 `linker` 两个身份记录。
- `sources`: 源文件相对路径 + sha256（保持顺序）
- `headers`: 每个源导入的传递头/清单/impl/兄弟实现摘要，条目为
  `<sourcePath>::<importName>` + sha256；摘要覆盖 `.mr` 正文、同名 `.manifest`、
  manifest `impl` 指向的 `.obr` 及递归导入；缺失头用 `missing-header:<name>` 占位并
  记录在 `options.missingHeaders`。
- `libraries`: 显式库文件路径 + sha256
- `objects`: 对象路径/成员名 + sha256（保持顺序；链接时对象顺序参与 key）
- `archives`: 归档名 + 整包 sha256 + 成员 `{name, sha256}` 列表（归档成员变化会同时
  失效归档和链接 key）

`build-guest --zbin` 与 `build-kernel` 的整目标编译都通过
`buildZbinSourceTargetInput()` 构造同一套 key。两者的 `kernel` 目标在源列表、
include 顺序、flags 和输出 basename 相同时会得到相同 key，可共享缓存条目。

对象/归档/链接辅助构造器：

- `buildZbinObjectCacheInput()`：`obrc -c -zbin` 单源对象；覆盖源/头/loader flags/
  include/compiler hash/ABI 等。
- `buildZbinArchiveCacheInput()`：`obrar r --zbin`；覆盖成员名与成员 hash、顺序、
  flags、`obrar` 工具 hash。
- `buildZbinLinkCacheInput()`：`obrld -zbin`；覆盖对象 hash/顺序、归档 hash 与成员
  hash、链接 flags/include、目标 kind/entry/stack 等选项，以及 `obrc` 与 `obrld`
  两个工具 hash（任一变化都失效）。

## 3. 目录布局与默认策略

默认缓存目录：

- 新 ZBIN 路径（`build-guest --zbin`、`build-kernel` 默认 ZBIN、`zbin-build`）：
  `<repo>/.cache/zbin`
- 旧 legacy 路径：`<repo>/.cache/obr`（`--legacy` / `--serial` / legacy 增量原样）

优先级（新 ZBIN 路径）：

1. CLI `--cache-dir <dir>`（相对仓库根解析）
2. 环境变量 `ZEROS_ZBIN_CACHE_DIR`
3. `<repo>/.cache/zbin`

裁剪上限：CLI `--cache-max-bytes <n>` > 环境变量 `ZEROS_ZBIN_CACHE_MAX_BYTES` > 0
（不限制）。非负整数，非法值报错。

目录布局：

```text
<cacheDir>/entries/<key 前两位>/<key>.json       # 确定性 manifest
<cacheDir>/entries/<key 前两位>/<key>.<i>.bin    # content-hashed artifact blob
```

manifest 记录 `schema`、`key`、规范化 `input`、`artifacts[{name,bytes,sha256}]`。
artifact 名只使用主输出 basename 及 `.debug`/`.obrmeta`/`.drvmeta` 侧车名，不写绝对路径。
`.drvmeta` sidecar 按 `obr-driver-meta 1` schema 校验（UTF-8、LF-only、module/version/abi/至少一条
match/provides），拒绝重复 artifact、缺失必需 sidecar 以及不匹配主输出名的未知 sidecar；命中物化时
若 bundle 不含 `.drvmeta` 会清除输出路径旁遗留的旧 sidecar。

## 4. 校验、自愈与裁剪

读取 `readZbinCache` 时逐项校验：

1. manifest 可读、JSON 完整、`schema` 与 `key` 匹配；
2. `input` 能重新规范化且哈希等于 key；若传 `expectedInput` 必须一致；
3. 每个 artifact 名称合法、blob 存在、字节数一致、sha256 一致；
4. 调用方可选 `validateArtifact`/`validateArtifacts` 做语义校验（例如 ZBIN 主输出
   必须可被 `zbinView.parseZbin` 解析且 `kindName` 为目标类型，`.debug` 侧车用
   `validateZbinDebug` 交叉校验 code hash）。

任一失败（缺失 blob、截断 manifest、位翻转、语义不符）会删除该 key 的 manifest 与
所有 blob，返回 `status=corrupt`，调用方记录 `corrupt` 并重新编译、写回新条目；下次
增量构建即可命中。`--force` 跳过读取但重新构建并刷新条目。

`pruneZbinCache(cacheDir, maxBytes)` 按条目（manifest + 所有 blob）成组删除，按条目
文件写入时间从旧到新裁剪，直到总字节数不超过上限；不会留下半截条目。缓存当前不在
命中时更新 mtime，因此“最旧”等价于最早写入/刷新的条目。

## 5. CLI 行为

### build-guest.mjs

```bash
node ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs --zbin --incremental --jobs 4
node ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs --zbin --incremental --jobs 4 \
  --cache-dir .cache/zbin --cache-max-bytes 268435456 --verify
node ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs --zbin --incremental --force --verbose
```

- 只有 `--zbin` 且 `--incremental`（且未 `--full`）启用新缓存读写；`--zbin` 默认
  full 直接编译不读写缓存（保持原行为）；`--force` 在 incremental 下跳过读取、重新
  编译并写回缓存。
- 产物按主输出 + 可选 `.debug`（`--debug-maps` 的 kernel/sh 等带 `-debug` 目标）+
  可选 `.drvmeta`（driver 目标）+ 可选 `.obrmeta` 打包进同一条目；命中时原子写回并执行原
  chmod/finalize。driver 目标的 `.drvmeta` 缺失/损坏按缓存损坏处理并重建；清单只索引当前
  非临时 driver 目标，校验 sidecar 与目标元数据一致并清理目录内遗留旧 `.drvmeta`。
  `build-guest --zbin` 的 driver 目标产出 ZBIN kind=3 仅用于编译/打包/缓存校验；当前产品
  默认仍以 legacy 后端生成可运行 ZPB1 `.zo` 驱动（ZBIN 客运行时不支持旧位地址 home 与
  57/170/171 服务）。
- 命中/损坏/缺失自动重建；输出摘要保持
  `guest ok mode=zbin-cache targets=... hits=... misses=... [corrupt=n] jobs=... ms=...`。
- `--verify` 保留 kernel 全量对比验证（`verify kernel ok sha256=...`）。
- `--cache-max-bytes` 构建后调用新 ZBIN 缓存裁剪；`--cache-dir`/环境变量见上。

### build-kernel.mjs

```bash
node ZerOS-PRO/Hardware/Nas/Server/build-kernel.mjs               # 默认 ZBIN 内容寻址增量
node ZerOS-PRO/Hardware/Nas/Server/build-kernel.mjs --full        # 强制全量（不读/写缓存）
node ZerOS-PRO/Hardware/Nas/Server/build-kernel.mjs --force --verbose
node ZerOS-PRO/Hardware/Nas/Server/build-kernel.mjs --debug --verify-full
node ZerOS-PRO/Hardware/Nas/Server/build-kernel.mjs --cache-dir .cache/zbin --cache-max-bytes 268435456
```

- 默认路径（无 `--legacy`/`--full`）按整目标内容寻址缓存：未命中用唯一临时目录调用
  `obrc -zbin --heap-bytes 33554432 --bit-address-memory ...`，打包主输出及可选
  `.debug` 写入缓存并原子落盘；命中直接校验/物化，不重新编译。
- `--full` 新鲜全量编译，不读也不写缓存；`--force` 忽略读取、重编并刷新条目。
- `--debug` 把 `.debug` 侧车纳入 key 与 artifact bundle；非 debug 命中/重建会清除旧
  `.debug`，避免陈旧映射。
- `--verify-full` 在增量构建后再跑一次新鲜全量编译到唯一临时目录，比较主输出 sha256；
  `--debug` 时同时比较 `.debug` 侧车；输出保留 `full=<sha256>`。
- 输出保持 `kernel image ok ...` 与 `kernel-full ok <path> sha256=<hash> ...` 前缀/
  字段；增量摘要附加 `cache=hit|miss hits=N misses=N [corrupt=N] key=<key>`。
- 默认缓存目录 `.cache/zbin`；`--legacy` 分支仍完全走旧 `Cache.mjs`/`LinkCache.mjs`
  与 `.cache/obr`，`--object`/`--no-link-cache`/`--clear-link-cache` 等 legacy 语义不变。
- 支持诊断/回归注入（仅 ZBIN 路径）：
  - `ZEROS_ZBIN_KERNEL_PLAN=<json>`：用最小 fixture plan 替换默认 kernel target（字段
    `id`/`sources`/`includes`/`linkFlags`/`output`，可选 `heapBytes`/`bitAddressMemory`/
    `zbinArgs`），不改变默认无环境变量时的目标、产物与命令行契约。
  - `ZEROS_ZBIN_OBRC=<path>`：替换 ZBIN 路径编译器以验证 compiler hash 失效。
  - `ZEROS_ZBIN_GUEST_PLAN=<json>`：build-guest ZBIN 路径的诊断 fixture plan（`targets`
    数组字段同 `Plan.mjs` 目标，`skipProvision` 默认 true），默认不设置时走正常
    `guestTargets()` 与 provision。

### zbin-build.mjs

```bash
node Toolchain/zbin-build.mjs --project project.json --out out \
  --cache-dir .cache/zbin --incremental --verify
node Toolchain/zbin-build.mjs --project project.json --out out \
  --cache-dir .cache/zbin --cache-max-bytes 268435456
```

`zbin-build` 保留原有语义：`--incremental` 读+写缓存，`--full`/`--force` 跳过读取但
仍写入缓存（`--no-cache` 完全禁用），`--verify` 对每个缓存命中重编比对 artifact
hash；目标 key 已覆盖格式/ABI/ISA/编译器 hash/源/头/库/对象/归档成员/flags/kind。
新增 `--cache-max-bytes` 与环境变量默认目录/上限策略，并在构建结束后调用同一
`pruneZbinCache`。

### 缓存维护 CLI

```bash
node Toolchain/zbin-cache.mjs path
node Toolchain/zbin-cache.mjs stats  --cache-dir .cache/zbin
node Toolchain/zbin-cache.mjs list   --cache-dir .cache/zbin
node Toolchain/zbin-cache.mjs verify --cache-dir .cache/zbin
node Toolchain/zbin-cache.mjs prune  --cache-max-bytes 268435456
node Toolchain/zbin-cache.mjs clear  --cache-dir .cache/zbin
```

`verify` 会逐条重新校验 manifest 与所有 blob sha256/字节数，发现损坏条目自动删除并
以非零退出码报告数量；`list/stats` 只读不改缓存；`clear` 删除 `entries/` 下全部条目。

## 6. 为什么 build-guest/build-kernel 采用整目标缓存

当前编译器分离编译与整程序编译尚不能保证逐字节一致：

- `obrc -c` 明确不读取 `.manifest` 的 `impl` 列表，单独链接需要调用方自行收集闭包；
- 当前 `obrld -zbin` 对象级链接与 `obrc` 整程序编译的容器布局/符号表不同（例如仓库
  `zcp3lib/zcp3main` fixture：整程序全量 1218 B，对象/归档链接 1234 B，均合法但
  sha256 不同）；
- 个别内建/库函数语义只在整程序编译时完成（例如 `obr::ui::present` 的单一
  `__zap__` 体在 `-c` 单源对象里退化为未解析导入 `obr_ui_present`）。

因此，在不能满足“full 与增量逐字节一致”的前提下，`build-guest --zbin --incremental`
和 `build-kernel` 默认 ZBIN 采用整目标内容寻址缓存（主产物 + 侧车一次性校验/命中），
以内容 key 覆盖全部源/头/flags/compiler/kind 维度；可靠保证 full 与 warm incremental
产物逐字节一致。`ZbinSupport` 同时提供并在测试中验证了 ZBIN 对象/归档/链接缓存
key 构造器与会话接口；待编译器分离编译语义对齐后，可在其上接入对象级流水线。

## 7. 确定性验证与回归

```bash
node Toolchain/zbin-support.test.mjs
node Toolchain/zbin-cache.test.mjs
node Toolchain/zbin-image.test.mjs
node Toolchain/zbin-build.mjs --project <project.json> --out <dir> --cache-dir <cache> --incremental --verify
```

回归覆盖：

- key 各维度失效（格式/ABI/ISA/endian/指令宽度/寄存器数/语言版本/编译器与链接器
  hash/target/kind/flags/--heap-bytes/--bit-address-memory/-debug/include/source/
  header/manifest/impl/缺失头/对象/归档成员/顺序）；
- manifest 截断、blob 位翻转、缺失、语义校验失败后的自愈重建；
- 整条目裁剪、`list/verify/clear` CLI；
- 真实 `obrc -c`/`obrar`/`obrld` 对象/归档/链接缓存命中与失效；
- `build-guest --zbin --incremental` 最小 fixture 冷/热命中、输出逐字节一致、损坏
  重建、源/flags/`-debug` 侧车缓存与默认环境变量目录；
- `build-kernel` fixture 冷/热命中、`--force`、`--debug`、`--verify-full`、源/头/
  flags/编译器 hash 失效、blob/manifest 损坏自愈、裁剪与 build-guest kernel 目标
  跨工具命中；
- legacy `--legacy --dry-run` 摘要不变。
